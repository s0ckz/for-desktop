// Screen share audio on macOS, in the two shapes win-app-audio provides on
// Windows and with the same wire format (48 kHz interleaved stereo s16
// chunks), so everything downstream of it -- appAudio.ts, the injected page
// patch -- is shared:
//
//   startSystemExcluding()  whole-screen share: everything audible except
//                           this app's own output (the call the sharer is
//                           on) and the voice/chat apps the caller names.
//   start()                 window share: only the application that owns the
//                           shared window.
//
// Chromium's own tap (`audio: "loopback"`) can leave out its own process and
// nothing else, and has no per-application mode Electron exposes, hence a
// tap of our own. Mechanism, all CoreAudio process-tap API (macOS 14.2+):
//   1. a tap over a list of process objects -- "everything but these" for
//      the system mix, "only these" for a window share
//   2. a private aggregate device whose only member is that tap
//   3. an IOProc on the aggregate device, which is where the samples arrive
// The list is of *process objects*, which come and go: a voice app can start
// mid-share, and an application often has no audio process at all until it
// first plays something. So the list is recomputed once a second and pushed
// to the live tap.
//
// Everything except the IOProc runs on the JS thread, the rescan timer
// included (the main dispatch queue is that thread in an Electron main
// process).
#import <AppKit/AppKit.h>
#import <CoreAudio/AudioHardware.h>
#import <CoreAudio/AudioHardwareTapping.h>
#import <CoreAudio/CATapDescription.h>
#import <CoreAudio/CoreAudio.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#include <libproc.h>
#include <sys/param.h>
#include <sys/proc_info.h>

#include <unistd.h>

#include <atomic>
#include <cstdint>
#include <cstdlib>
#include <memory>
#include <set>
#include <string>
#include <vector>

#include <napi.h>

#include "pcm.h"

namespace {

using mac_app_audio::IsSameOrSubBundle;
using mac_app_audio::MatchesAny;
using mac_app_audio::StereoS16Converter;
using mac_app_audio::ToLowerAscii;

const AudioObjectPropertyAddress kProcessListAddress = {
    kAudioHardwarePropertyProcessObjectList, kAudioObjectPropertyScopeGlobal,
    kAudioObjectPropertyElementMain};
const AudioObjectPropertyAddress kProcessPidAddress = {
    kAudioProcessPropertyPID, kAudioObjectPropertyScopeGlobal,
    kAudioObjectPropertyElementMain};
const AudioObjectPropertyAddress kProcessBundleIdAddress = {
    kAudioProcessPropertyBundleID, kAudioObjectPropertyScopeGlobal,
    kAudioObjectPropertyElementMain};
const AudioObjectPropertyAddress kTapDescriptionAddress = {
    kAudioTapPropertyDescription, kAudioObjectPropertyScopeGlobal,
    kAudioObjectPropertyElementMain};
const AudioObjectPropertyAddress kTapFormatAddress = {
    kAudioTapPropertyFormat, kAudioObjectPropertyScopeGlobal,
    kAudioObjectPropertyElementMain};
const AudioObjectPropertyAddress kNominalSampleRateAddress = {
    kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal,
    kAudioObjectPropertyElementMain};

struct AudioProcess {
  AudioObjectID object;
  pid_t pid;
  // Bundle id, or the executable name for a process that has none.
  std::string name;
};

struct Session {
  AudioObjectID tap = kAudioObjectUnknown;
  AudioObjectID aggregate = kAudioObjectUnknown;
  AudioDeviceIOProcID io_proc = nullptr;
  CATapDescription* description = nil;
  // Handed to CoreAudio as the IOProc's client data. Owning a reference of
  // its own keeps the session alive for as long as the IO thread can still
  // call in, including the case where CoreAudio refuses to let go of it.
  std::shared_ptr<Session>* holder = nullptr;

  // false: system mix, the tap lists what is left out.
  // true: window share, the tap lists what is let in.
  bool include = false;
  std::vector<std::string> blocklist;  // system mix; lowercase bundle ids
  pid_t root_pid = 0;                  // window share; owner of the window
  std::string root_bundle;             // window share; lowercase, may be ""
  std::string self_bundle;             // lowercase
  // The process objects currently handed to the tap, in whichever sense
  // `include` gives them.
  std::set<AudioObjectID> tap_objects;
  std::vector<AudioProcess> in_mix;
  uint32_t scans = 0;
  dispatch_source_t timer = nil;

  Napi::ThreadSafeFunction on_chunk;
  std::atomic<bool> running{false};
  std::atomic<double> input_rate{0.0};
  StereoS16Converter converter;  // IO thread only
};

std::shared_ptr<Session> g_session;
std::string g_last_error;

std::string Describe(const char* what, OSStatus status) {
  char code[5] = {static_cast<char>((status >> 24) & 0xff),
                  static_cast<char>((status >> 16) & 0xff),
                  static_cast<char>((status >> 8) & 0xff),
                  static_cast<char>(status & 0xff), 0};
  bool printable = true;
  for (int i = 0; i < 4; ++i) {
    if (code[i] < 0x20 || code[i] > 0x7e) printable = false;
  }
  std::string out = std::string(what) + " failed (OSStatus " +
                    std::to_string(static_cast<int>(status));
  if (printable) out += std::string(" '") + code + "'";
  return out + ")";
}

bool ListProcesses(std::vector<AudioProcess>& out, std::string& error) {
  UInt32 size = 0;
  OSStatus status = AudioObjectGetPropertyDataSize(
      kAudioObjectSystemObject, &kProcessListAddress, 0, nullptr, &size);
  if (status != noErr) {
    error = Describe("reading the audio process list size", status);
    return false;
  }
  std::vector<AudioObjectID> objects(size / sizeof(AudioObjectID));
  if (objects.empty()) return true;
  status = AudioObjectGetPropertyData(kAudioObjectSystemObject,
                                      &kProcessListAddress, 0, nullptr, &size,
                                      objects.data());
  if (status != noErr) {
    error = Describe("reading the audio process list", status);
    return false;
  }
  objects.resize(size / sizeof(AudioObjectID));

  out.reserve(objects.size());
  for (AudioObjectID object : objects) {
    AudioProcess process{object, 0, {}};

    pid_t pid = 0;
    UInt32 pid_size = sizeof(pid);
    if (AudioObjectGetPropertyData(object, &kProcessPidAddress, 0, nullptr,
                                   &pid_size, &pid) == noErr) {
      process.pid = pid;
    }

    CFStringRef bundle = nullptr;
    UInt32 bundle_size = sizeof(bundle);
    if (AudioObjectGetPropertyData(object, &kProcessBundleIdAddress, 0,
                                   nullptr, &bundle_size, &bundle) == noErr &&
        bundle != nullptr) {
      // The property hands over a +1 reference.
      NSString* owned = CFBridgingRelease(bundle);
      const char* utf8 = owned.UTF8String;
      if (utf8) process.name = utf8;
    }
    if (process.name.empty() && process.pid > 0) {
      char buffer[2 * MAXCOMLEN + 1] = {0};
      if (proc_name(process.pid, buffer, sizeof(buffer)) > 0) {
        process.name = buffer;
      }
    }

    // A process that exited between the list and these reads has neither.
    if (process.pid <= 0 && process.name.empty()) continue;
    out.push_back(std::move(process));
  }
  return true;
}

bool IsSelf(const Session& session, const std::string& lower_name) {
  return IsSameOrSubBundle(lower_name, session.self_bundle);
}

// Whether `pid` was started, directly or not, by `ancestor`. Helpers that do
// not share their application's bundle id are still its children.
bool IsDescendantOf(pid_t pid, pid_t ancestor) {
  if (pid <= 1 || ancestor <= 1) return false;
  for (int depth = 0; depth < 8; ++depth) {
    struct proc_bsdinfo info = {};
    if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) !=
        static_cast<int>(sizeof(info))) {
      return false;
    }
    pid = static_cast<pid_t>(info.pbi_ppid);
    if (pid == ancestor) return true;
    if (pid <= 1) return false;
  }
  return false;
}

// Whether this process's sound belongs in what the far end hears. This app
// itself never does, in either mode: its output is the call.
bool InMix(const Session& session, const AudioProcess& process) {
  const std::string name = ToLowerAscii(process.name);
  if (IsSelf(session, name)) return false;
  if (!session.include) return !MatchesAny(name, session.blocklist);
  return process.pid == session.root_pid ||
         IsSameOrSubBundle(name, session.root_bundle) ||
         IsDescendantOf(process.pid, session.root_pid);
}

NSArray<NSNumber*>* ToObjectArray(const std::set<AudioObjectID>& objects) {
  NSMutableArray<NSNumber*>* array =
      [NSMutableArray arrayWithCapacity:objects.size()];
  for (AudioObjectID object : objects) {
    [array addObject:@(object)];
  }
  return array;
}

OSStatus SetTapDescription(AudioObjectID tap, CATapDescription* description) {
  // CoreAudio does not take ownership, hence the non-owning bridge.
  void* pointer = (__bridge void*)description;
  return AudioObjectSetPropertyData(tap, &kTapDescriptionAddress, 0, nullptr,
                                    sizeof(CATapDescription*), &pointer);
}

double ReadNominalSampleRate(AudioObjectID device) {
  Float64 rate = 0.0;
  UInt32 size = sizeof(rate);
  if (AudioObjectGetPropertyData(device, &kNominalSampleRateAddress, 0,
                                 nullptr, &size, &rate) != noErr) {
    return 0.0;
  }
  return rate;
}

// Runs on CoreAudio's IO thread. It allocates and takes the thread-safe
// function's lock, which a real-time thread should not do; the cost of
// missing a deadline here is a gap in *our capture* only, and the
// alternative (a lock-free ring plus a drain thread) is not worth carrying
// until a Mac shows this glitching.
OSStatus IoProc(AudioObjectID,
                const AudioTimeStamp*,
                const AudioBufferList* input,
                const AudioTimeStamp*,
                AudioBufferList*,
                const AudioTimeStamp*,
                void* client) {
  Session* session = static_cast<std::shared_ptr<Session>*>(client)->get();
  if (!session->running.load(std::memory_order_acquire)) return noErr;
  if (input == nullptr || input->mNumberBuffers == 0) return noErr;

  const AudioBuffer& first = input->mBuffers[0];
  const UInt32 channels = first.mNumberChannels;
  if (first.mData == nullptr || channels == 0) return noErr;

  // The tap delivers 32-bit float. One interleaved buffer is what it has
  // been observed to send; one buffer per channel is handled too, since
  // nothing in the API promises the layout.
  const float* left = static_cast<const float*>(first.mData);
  const float* right = left;
  size_t stride = channels;
  size_t frames = first.mDataByteSize / (sizeof(float) * channels);
  if (channels == 1 && input->mNumberBuffers >= 2 &&
      input->mBuffers[1].mData != nullptr &&
      input->mBuffers[1].mNumberChannels == 1 &&
      input->mBuffers[1].mDataByteSize == first.mDataByteSize) {
    right = static_cast<const float*>(input->mBuffers[1].mData);
    stride = 1;
  } else if (channels >= 2) {
    right = left + 1;
  }

  auto* chunk = new std::vector<int16_t>();
  session->converter.Convert(left, right, stride, frames,
                             session->input_rate.load(std::memory_order_relaxed),
                             *chunk);
  if (chunk->empty()) {
    delete chunk;
    return noErr;
  }

  const napi_status queued = session->on_chunk.NonBlockingCall(
      chunk, [](Napi::Env env, Napi::Function callback,
                std::vector<int16_t>* data) {
        // Copy, not an external buffer: Electron's V8 sandbox rejects
        // buffers backed by memory it did not allocate.
        callback.Call({Napi::Buffer<int16_t>::Copy(env, data->data(),
                                                   data->size())});
        if (env.IsExceptionPending()) env.GetAndClearPendingException();
        delete data;
      });
  if (queued != napi_ok) delete chunk;
  return noErr;
}

// Reverses Start in the opposite order. Safe on a partially built session.
void Teardown(const std::shared_ptr<Session>& session) {
  session->running.store(false, std::memory_order_release);
  if (session->timer != nil) {
    dispatch_source_cancel(session->timer);
    session->timer = nil;
  }

  bool io_thread_may_still_call = false;
  if (session->aggregate != kAudioObjectUnknown &&
      session->io_proc != nullptr) {
    if (AudioDeviceStop(session->aggregate, session->io_proc) != noErr) {
      io_thread_may_still_call = true;
    }
    if (AudioDeviceDestroyIOProcID(session->aggregate, session->io_proc) !=
        noErr) {
      io_thread_may_still_call = true;
    }
    session->io_proc = nullptr;
  }
  if (session->aggregate != kAudioObjectUnknown) {
    AudioHardwareDestroyAggregateDevice(session->aggregate);
    session->aggregate = kAudioObjectUnknown;
  }
  if (session->tap != kAudioObjectUnknown) {
    AudioHardwareDestroyProcessTap(session->tap);
    session->tap = kAudioObjectUnknown;
  }
  session->description = nil;

  if (session->holder != nullptr) {
    // If CoreAudio did not confirm the IOProc is gone, its thread may fire
    // once more with this pointer. Leaking one small object is the price of
    // that never being a use-after-free; `running` is already false, so
    // such a call returns before touching anything else.
    if (!io_thread_may_still_call) delete session->holder;
    session->holder = nullptr;
  }
  if (session->on_chunk) {
    session->on_chunk.Release();
    session->on_chunk = Napi::ThreadSafeFunction();
  }
}

// Sorts the current audio processes into the mix or out of it, and fills in
// the list the tap needs for that (see Session::include).
void Sort(const Session& session, std::vector<AudioProcess> processes,
          std::vector<AudioProcess>& in_mix,
          std::set<AudioObjectID>& tap_objects) {
  for (AudioProcess& process : processes) {
    const bool mixed = InMix(session, process);
    if (mixed == session.include) tap_objects.insert(process.object);
    if (mixed) in_mix.push_back(std::move(process));
  }
}

// Recomputes the tap's process list and, if it changed, updates the live
// tap. Also refreshes the device rate, which moves when the output device
// does.
void Rescan(Session& session) {
  std::vector<AudioProcess> processes;
  std::string error;
  if (!ListProcesses(processes, error)) {
    g_last_error = error;
    return;
  }
  ++session.scans;

  std::set<AudioObjectID> tap_objects;
  std::vector<AudioProcess> in_mix;
  Sort(session, std::move(processes), in_mix, tap_objects);
  session.in_mix = std::move(in_mix);

  if (tap_objects != session.tap_objects) {
    session.description.processes = ToObjectArray(tap_objects);
    const OSStatus status =
        SetTapDescription(session.tap, session.description);
    if (status == noErr) {
      session.tap_objects = std::move(tap_objects);
    } else {
      // Left unequal on purpose so the next scan tries again.
      g_last_error = Describe("updating the tap's process list", status);
    }
  }

  const double rate = ReadNominalSampleRate(session.aggregate);
  if (rate > 0.0) session.input_rate.store(rate, std::memory_order_relaxed);
}

Napi::Object ToJs(Napi::Env env, const AudioProcess& process) {
  Napi::Object object = Napi::Object::New(env);
  object.Set("pid", Napi::Number::New(env, process.pid));
  object.Set("name", Napi::String::New(env, process.name));
  return object;
}

Napi::Value Fail(Napi::Env env, const std::string& message) {
  g_last_error = message;
  Napi::Error::New(env, message).ThrowAsJavaScriptException();
  return env.Undefined();
}

Napi::Value IsSupported(const Napi::CallbackInfo& info) {
  const NSOperatingSystemVersion minimum = {14, 2, 0};
  return Napi::Boolean::New(
      info.Env(),
      [[NSProcessInfo processInfo] isOperatingSystemAtLeastVersion:minimum]);
}

Napi::Value ListAudioProcesses(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  Napi::Array result = Napi::Array::New(env);
  std::vector<AudioProcess> processes;
  std::string error;
  if (!ListProcesses(processes, error)) {
    g_last_error = error;
    return result;
  }
  uint32_t index = 0;
  for (const AudioProcess& process : processes) {
    result.Set(index++, ToJs(env, process));
  }
  return result;
}

std::string SelfBundle() {
  // Every sound this app makes comes out of a helper process whose bundle id
  // extends the main one, so the main id covers the whole app.
  NSString* bundle = [[NSBundle mainBundle] bundleIdentifier];
  return bundle.UTF8String ? ToLowerAscii(bundle.UTF8String) : std::string();
}

// Builds the tap, the aggregate device and the IOProc for a session whose
// mode and process list are already set, and starts it. Returns what went
// wrong, or an empty string; a failed session has been torn down.
std::string Open(Napi::Env env,
                 const std::shared_ptr<Session>& session,
                 Napi::Function on_chunk) {
  // Neither kind is bound to an output device: the tap follows the sound
  // wherever it is played, so switching headphones mid-share needs no
  // handling here.
  NSArray<NSNumber*>* objects = ToObjectArray(session->tap_objects);
  session->description =
      session->include
          ? [[CATapDescription alloc] initStereoMixdownOfProcesses:objects]
          : [[CATapDescription alloc]
                initStereoGlobalTapButExcludeProcesses:objects];
  if (session->description == nil) {
    return "could not create the tap description";
  }
  [session->description setName:@"Stoat screen share audio"];
  [session->description setPrivate:YES];

  OSStatus status =
      AudioHardwareCreateProcessTap(session->description, &session->tap);
  if (status != noErr || session->tap == kAudioObjectUnknown) {
    session->tap = kAudioObjectUnknown;
    return Describe("creating the process tap", status);
  }

  // The converter assumes float samples; say so now rather than emit noise.
  AudioStreamBasicDescription format = {};
  UInt32 format_size = sizeof(format);
  const bool have_format =
      AudioObjectGetPropertyData(session->tap, &kTapFormatAddress, 0, nullptr,
                                 &format_size, &format) == noErr;
  if (have_format && (format.mFormatID != kAudioFormatLinearPCM ||
                      !(format.mFormatFlags & kAudioFormatFlagIsFloat) ||
                      format.mBitsPerChannel != 32)) {
    Teardown(session);
    return "the tap's sample format is not 32-bit float";
  }

  NSDictionary* aggregate_properties = @{
    @kAudioAggregateDeviceNameKey : @"Stoat screen share audio",
    @kAudioAggregateDeviceUIDKey : [[NSUUID UUID] UUIDString],
    @kAudioAggregateDeviceTapListKey : @[ @{
      @kAudioSubTapUIDKey : [[session->description UUID] UUIDString],
      @kAudioSubTapDriftCompensationKey : @YES,
    } ],
    @kAudioAggregateDeviceTapAutoStartKey : @NO,
    @kAudioAggregateDeviceIsPrivateKey : @YES,
  };
  status = AudioHardwareCreateAggregateDevice(
      (__bridge CFDictionaryRef)aggregate_properties, &session->aggregate);
  if (status != noErr || session->aggregate == kAudioObjectUnknown) {
    session->aggregate = kAudioObjectUnknown;
    Teardown(session);
    return Describe("creating the aggregate device", status);
  }

  double rate = ReadNominalSampleRate(session->aggregate);
  if (!(rate > 0.0) && have_format) rate = format.mSampleRate;
  if (!(rate > 0.0)) {
    Teardown(session);
    return "could not determine the capture sample rate";
  }
  session->input_rate.store(rate, std::memory_order_relaxed);

  session->on_chunk = Napi::ThreadSafeFunction::New(
      env, on_chunk, "mac-app-audio chunk", 0, 1);
  session->on_chunk.Unref(env);  // never the reason the app stays open

  // The first call ever made by this app is where macOS shows the "System
  // Audio Recording" prompt, and it does not return until the user answers
  // (or about a minute passes). That wait happens on the JS thread.
  session->holder = new std::shared_ptr<Session>(session);
  status = AudioDeviceCreateIOProcID(session->aggregate, IoProc,
                                     session->holder, &session->io_proc);
  if (status != noErr || session->io_proc == nullptr) {
    session->io_proc = nullptr;
    Teardown(session);
    return Describe("attaching to the aggregate device", status);
  }

  // Without the permission the tap still "works" and delivers silence.
  // Writing the description back is refused in that state, which makes it
  // the one way to tell.
  status = SetTapDescription(session->tap, session->description);
  if (status != noErr) {
    Teardown(session);
    return Describe("probing the tap (System Audio Recording permission is "
                    "probably not granted)",
                    status);
  }

  session->running.store(true, std::memory_order_release);
  status = AudioDeviceStart(session->aggregate, session->io_proc);
  if (status != noErr) {
    Teardown(session);
    return Describe("starting the aggregate device", status);
  }

  // Weak, so a timer that fires during teardown finds nothing to do.
  std::weak_ptr<Session> weak = session;
  session->timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0,
                                          dispatch_get_main_queue());
  dispatch_source_set_timer(session->timer,
                            dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC),
                            NSEC_PER_SEC, NSEC_PER_SEC / 10);
  dispatch_source_set_event_handler(session->timer, ^{
    const std::shared_ptr<Session> live = weak.lock();
    if (live && live == g_session) Rescan(*live);
  });
  dispatch_resume(session->timer);

  g_session = session;
  g_last_error.clear();
  return std::string();
}

Napi::Value StartSystemExcluding(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 2 || !info[0].IsArray() || !info[1].IsFunction()) {
    Napi::TypeError::New(env, "expected (string[], function)")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }
  if (g_session) return Fail(env, "capture already running");

  auto session = std::make_shared<Session>();
  const Napi::Array names = info[0].As<Napi::Array>();
  for (uint32_t i = 0; i < names.Length(); ++i) {
    const Napi::Value entry = names.Get(i);
    if (!entry.IsString()) continue;
    std::string name = ToLowerAscii(entry.As<Napi::String>().Utf8Value());
    if (!name.empty()) session->blocklist.push_back(std::move(name));
  }
  session->self_bundle = SelfBundle();

  std::vector<AudioProcess> processes;
  std::string error;
  if (!ListProcesses(processes, error)) return Fail(env, error);

  Napi::Object report = Napi::Object::New(env);
  Napi::Array enumerated = Napi::Array::New(env);
  Napi::Array blocked = Napi::Array::New(env);
  Napi::Array started = Napi::Array::New(env);
  uint32_t enumerated_count = 0, blocked_count = 0, started_count = 0;
  for (const AudioProcess& process : processes) {
    enumerated.Set(enumerated_count++, ToJs(env, process));
    if (InMix(*session, process)) {
      started.Set(started_count++, ToJs(env, process));
      continue;
    }
    Napi::Object entry = ToJs(env, process);
    entry.Set("reason",
              Napi::String::New(
                  env, IsSelf(*session, ToLowerAscii(process.name))
                           ? "self-tree"
                           : "blocklist"));
    blocked.Set(blocked_count++, entry);
  }
  report.Set("enumerated", enumerated);
  report.Set("blocked", blocked);
  report.Set("started", started);
  report.Set("failed", Napi::Array::New(env));

  Sort(*session, std::move(processes), session->in_mix, session->tap_objects);
  error = Open(env, session, info[1].As<Napi::Function>());
  if (!error.empty()) return Fail(env, error);
  return report;
}

// The process that owns a window, from the CGWindowID that the tail of a
// desktopCapturer source id ("window:<id>:0") is. 0 when there is none.
Napi::Value PidFromWindowHandle(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  int64_t window = 0;
  if (info.Length() >= 1 && info[0].IsNumber()) {
    window = info[0].As<Napi::Number>().Int64Value();
  } else if (info.Length() >= 1 && info[0].IsString()) {
    window = strtoll(info[0].As<Napi::String>().Utf8Value().c_str(), nullptr,
                     10);
  }
  if (window <= 0 || window > UINT32_MAX) return Napi::Number::New(env, 0);

  NSArray* windows = CFBridgingRelease(CGWindowListCopyWindowInfo(
      kCGWindowListOptionIncludingWindow, static_cast<CGWindowID>(window)));
  NSDictionary* entry = windows.firstObject;
  NSNumber* pid = entry[(__bridge NSString*)kCGWindowOwnerPID];
  return Napi::Number::New(env, pid ? pid.intValue : 0);
}

// Window share: only the application `pid` belongs to. The second argument
// (win-app-audio's includeTree) is accepted and ignored -- an application
// here is always its bundle plus its child processes, because the process
// that owns the window is rarely the one that plays the sound.
Napi::Value Start(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 3 || !info[0].IsNumber() || !info[2].IsFunction()) {
    Napi::TypeError::New(env, "expected (number, boolean, function)")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }
  if (g_session) return Fail(env, "capture already running");

  auto session = std::make_shared<Session>();
  session->include = true;
  session->root_pid = info[0].As<Napi::Number>().Int32Value();
  if (session->root_pid <= 1) return Fail(env, "invalid process id");
  session->self_bundle = SelfBundle();

  NSRunningApplication* application = [NSRunningApplication
      runningApplicationWithProcessIdentifier:session->root_pid];
  if (application.bundleIdentifier.UTF8String) {
    session->root_bundle =
        ToLowerAscii(application.bundleIdentifier.UTF8String);
  }
  // Sharing one of this app's own windows: the only audio it has is the
  // call, which the far end must not get back.
  if (IsSelf(*session, session->root_bundle) ||
      session->root_pid == getpid()) {
    return Fail(env, "refusing to capture this app's own audio");
  }

  std::vector<AudioProcess> processes;
  std::string error;
  if (!ListProcesses(processes, error)) return Fail(env, error);
  // An empty list is normal -- the application has not played anything
  // yet -- and the rescan picks its audio process up when it appears.
  Sort(*session, std::move(processes), session->in_mix, session->tap_objects);

  error = Open(env, session, info[2].As<Napi::Function>());
  if (!error.empty()) return Fail(env, error);
  return env.Undefined();
}

Napi::Value Stop(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (g_session) {
    Teardown(g_session);
    g_session.reset();
  }
  // Teardown above is synchronous; the promise only keeps the same contract
  // as win-app-audio, whose stop() joins threads off the JS thread.
  Napi::Promise::Deferred deferred = Napi::Promise::Deferred::New(env);
  deferred.Resolve(env.Undefined());
  return deferred.Promise();
}

Napi::Value LastError(const Napi::CallbackInfo& info) {
  return Napi::String::New(info.Env(), g_last_error);
}

// Rescans first, so what it reports is current rather than up to a second
// old.
Napi::Value MixState(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  Napi::Object state = Napi::Object::New(env);
  Napi::Array clients = Napi::Array::New(env);
  if (g_session) {
    Rescan(*g_session);
    uint32_t index = 0;
    for (const AudioProcess& process : g_session->in_mix) {
      clients.Set(index++, ToJs(env, process));
    }
  }
  state.Set("running", Napi::Boolean::New(
                           env, g_session && g_session->running.load()));
  state.Set("clients", clients);
  state.Set("scans", Napi::Number::New(env, g_session ? g_session->scans : 0));
  state.Set("lastError", Napi::String::New(env, g_last_error));
  return state;
}

Napi::Object Init(Napi::Env env, Napi::Object exports) {
  exports.Set("isSupported", Napi::Function::New(env, IsSupported));
  exports.Set("pidFromWindowHandle",
              Napi::Function::New(env, PidFromWindowHandle));
  exports.Set("start", Napi::Function::New(env, Start));
  exports.Set("listAudioProcesses",
              Napi::Function::New(env, ListAudioProcesses));
  exports.Set("startSystemExcluding",
              Napi::Function::New(env, StartSystemExcluding));
  exports.Set("stop", Napi::Function::New(env, Stop));
  exports.Set("lastError", Napi::Function::New(env, LastError));
  exports.Set("mixState", Napi::Function::New(env, MixState));
  exports.Set("sampleRate",
              Napi::Number::New(env, mac_app_audio::kOutputRate));
  exports.Set("channels", Napi::Number::New(env, 2));
  return exports;
}

}  // namespace

NODE_API_MODULE(mac_app_audio, Init)
