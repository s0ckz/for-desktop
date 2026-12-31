// Contracts for src/pcm.h. Build and run anywhere:
//   c++ -std=c++17 -Wall -Wextra -pedantic test-pcm.cc -o test-pcm && ./test-pcm
#include "src/pcm.h"

#include <cstdio>
#include <cstdlib>

using namespace mac_app_audio;

namespace {

int failures = 0;

void Check(bool ok, const char* what) {
  if (ok) return;
  std::fprintf(stderr, "FAIL: %s\n", what);
  ++failures;
}

const double kPi = 3.14159265358979323846;

std::vector<float> Sine(size_t frames, double rate, double hz, double amp) {
  std::vector<float> v(frames);
  for (size_t i = 0; i < frames; ++i) {
    v[i] = static_cast<float>(amp * std::sin(2.0 * kPi * hz * static_cast<double>(i) / rate));
  }
  return v;
}

// Feeds `in` (mono) through a converter in blocks of `block` frames.
std::vector<int16_t> Run(const std::vector<float>& in, double rate, size_t block) {
  StereoS16Converter c;
  std::vector<int16_t> out;
  for (size_t off = 0; off < in.size(); off += block) {
    const size_t n = in.size() - off < block ? in.size() - off : block;
    c.Convert(in.data() + off, in.data() + off, 1, n, rate, out);
  }
  return out;
}

void TestBundleMatching() {
  Check(IsSameOrSubBundle("com.hnc.discord", "com.hnc.discord"), "exact bundle");
  Check(IsSameOrSubBundle("com.hnc.discord.helper.renderer", "com.hnc.discord"), "helper bundle");
  Check(!IsSameOrSubBundle("com.hnc.discordptb", "com.hnc.discord"), "sibling with a longer name is not a helper");
  Check(!IsSameOrSubBundle("com.hnc.discord-other", "com.hnc.discord"), "dash is not a separator");
  Check(!IsSameOrSubBundle("com.hnc", "com.hnc.discord"), "parent does not match child");
  Check(!IsSameOrSubBundle("anything", ""), "empty owner matches nothing");
  Check(!IsSameOrSubBundle("", "com.hnc.discord"), "empty process matches nothing");
  Check(ToLowerAscii("Com.HNC.Discord") == "com.hnc.discord", "lowercasing");
  const std::vector<std::string> owners = {"us.zoom.xos", "com.tinyspeck.slackmacgap"};
  Check(MatchesAny("com.tinyspeck.slackmacgap.helper", owners), "matches any: helper");
  Check(!MatchesAny("com.apple.music", owners), "matches any: unrelated");
  Check(!MatchesAny("com.apple.music", {}), "empty list matches nothing");
}

void TestSampleConversion() {
  Check(ToS16(0.0f) == 0, "zero");
  Check(ToS16(1.0f) == 32767, "full scale positive");
  Check(ToS16(-1.0f) == -32767, "full scale negative");
  Check(ToS16(4.0f) == 32767, "clips high");
  Check(ToS16(-4.0f) == -32768, "clips low");
  Check(ToS16(std::nanf("")) == 0, "NaN becomes silence");
}

void TestPassthroughAndLayouts() {
  // Interleaved stereo at the output rate is a straight copy.
  const float interleaved[] = {0.5f, -0.5f, 0.25f, -0.25f};
  StereoS16Converter c;
  std::vector<int16_t> out;
  c.Convert(interleaved, interleaved + 1, 2, 2, 48000.0, out);
  Check(out.size() == 4, "48k interleaved: frame count");
  Check(out[0] == ToS16(0.5f) && out[1] == ToS16(-0.5f) && out[2] == ToS16(0.25f) && out[3] == ToS16(-0.25f),
        "48k interleaved: samples and channel order");

  // Planar stereo.
  const float l[] = {0.1f, 0.2f};
  const float r[] = {-0.1f, -0.2f};
  out.clear();
  StereoS16Converter p;
  p.Convert(l, r, 1, 2, 48000.0, out);
  Check(out.size() == 4 && out[0] == ToS16(0.1f) && out[1] == ToS16(-0.1f) && out[3] == ToS16(-0.2f), "48k planar");

  // Mono is duplicated to both channels.
  out.clear();
  StereoS16Converter m;
  m.Convert(l, l, 1, 2, 48000.0, out);
  Check(out.size() == 4 && out[0] == out[1] && out[2] == out[3], "mono duplicated");

  // Degenerate input produces nothing and does not crash.
  out.clear();
  m.Convert(l, l, 1, 0, 48000.0, out);
  m.Convert(l, l, 1, 2, 0.0, out);
  Check(out.empty(), "no frames or no rate: no output");
}

void TestResampling(double rate, const char* label) {
  const size_t frames = static_cast<size_t>(rate);  // one second
  const std::vector<float> in = Sine(frames, rate, 440.0, 0.5);

  const std::vector<int16_t> whole = Run(in, rate, frames);
  const std::vector<int16_t> blocks = Run(in, rate, 512);
  const std::vector<int16_t> odd = Run(in, rate, 37);

  // One second in is one second out, to within a frame.
  const long got = static_cast<long>(whole.size() / 2);
  Check(std::labs(got - 48000) <= 1, label);

  // Splitting the same input into blocks must not change a single sample:
  // that is the "seamless across callbacks" contract.
  Check(whole == blocks, "block size 512 matches one-shot output");
  Check(whole == odd, "block size 37 matches one-shot output");

  // And the result is the same tone: compare against an ideal 48 kHz sine.
  // Linear interpolation of 440 Hz stays well inside this bound at every
  // rate tested here.
  double worst = 0.0;
  for (size_t i = 0; i + 1 < whole.size(); i += 2) {
    const double ideal = 0.5 * std::sin(2.0 * kPi * 440.0 * static_cast<double>(i / 2) / 48000.0);
    const double err = std::fabs(static_cast<double>(whole[i]) / 32767.0 - ideal);
    if (err > worst) worst = err;
    Check(whole[i] == whole[i + 1], "resampled mono stays identical on both channels");
    if (failures) break;
  }
  Check(worst < 0.01, "resampled tone tracks the ideal sine");
}

void TestRateChangeResets() {
  StereoS16Converter c;
  std::vector<int16_t> out;
  const std::vector<float> a = Sine(441, 44100.0, 440.0, 0.5);
  c.Convert(a.data(), a.data(), 1, a.size(), 44100.0, out);
  const size_t before = out.size();
  // A device switch mid-share: the next block arrives at another rate and
  // must be handled from a clean state rather than a stale read position.
  const std::vector<float> b(480, 0.25f);
  c.Convert(b.data(), b.data(), 1, b.size(), 48000.0, out);
  Check(out.size() == before + 960, "rate change to 48k: passthrough frame count");
  Check(out[before] == ToS16(0.25f), "rate change: first sample comes from the new block");
}

}  // namespace

int main() {
  TestBundleMatching();
  TestSampleConversion();
  TestPassthroughAndLayouts();
  TestResampling(44100.0, "44.1k -> 48k duration");
  TestResampling(24000.0, "24k -> 48k duration");
  TestResampling(96000.0, "96k -> 48k duration");
  TestRateChangeResets();
  if (failures) {
    std::fprintf(stderr, "%d check(s) failed\n", failures);
    return EXIT_FAILURE;
  }
  std::puts("mac-app-audio pcm: all checks passed");
  return EXIT_SUCCESS;
}
