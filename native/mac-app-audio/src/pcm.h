// Platform-neutral half of the macOS system-audio addon: the exclusion rule
// and the PCM conversion. Nothing here touches CoreAudio, so it compiles and
// is unit tested on any host (test-pcm.cc, run by the Linux CI job) -- the
// part of this addon that can be verified without a Mac.
#pragma once

#include <cmath>
#include <cstddef>
#include <cstdint>
#include <string>
#include <string_view>
#include <vector>

namespace mac_app_audio {

constexpr double kOutputRate = 48000.0;

inline std::string ToLowerAscii(std::string_view in) {
  std::string out(in);
  for (char& c : out) {
    if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
  }
  return out;
}

// True when `process` is `owner` itself or one of its helper bundles
// ("com.hnc.Discord.helper" for "com.hnc.Discord"). The dot is what keeps
// "com.example.app-other" from matching "com.example.app". Both arguments
// must already be lowercase.
inline bool IsSameOrSubBundle(std::string_view process, std::string_view owner) {
  if (owner.empty() || process.size() < owner.size()) return false;
  if (process.compare(0, owner.size(), owner) != 0) return false;
  return process.size() == owner.size() || process[owner.size()] == '.';
}

inline bool MatchesAny(std::string_view process,
                       const std::vector<std::string>& owners) {
  for (const std::string& owner : owners) {
    if (IsSameOrSubBundle(process, owner)) return true;
  }
  return false;
}

inline int16_t ToS16(float v) {
  if (!(v == v)) return 0;  // NaN
  const float scaled = v * 32767.0f;
  if (scaled >= 32767.0f) return 32767;
  if (scaled <= -32768.0f) return -32768;
  return static_cast<int16_t>(std::lrintf(scaled));
}

// Turns whatever the tap delivers (float, any rate, mono or more) into the
// wire format the rest of the app expects: 48 kHz interleaved stereo s16.
//
// The resampler is linear interpolation, carried across calls so block
// boundaries are seamless. That is deliberately the simple choice: output
// devices overwhelmingly run at 48 kHz, where this is a plain copy, and the
// result feeds a lossy voice-grade encoder either way.
class StereoS16Converter {
 public:
  // `left`/`right` point at the first sample of each channel and `stride` is
  // the distance, in samples, between consecutive frames of one channel
  // (1 for planar data, the channel count for interleaved). Pass
  // right == left for mono. Appends to `out`.
  void Convert(const float* left, const float* right, size_t stride,
               size_t frames, double input_rate, std::vector<int16_t>& out) {
    if (frames == 0 || !(input_rate > 0.0)) return;
    if (input_rate != rate_) {
      rate_ = input_rate;
      has_prev_ = false;
      pos_ = 0.0;
    }

    if (rate_ == kOutputRate) {
      out.reserve(out.size() + frames * 2);
      for (size_t i = 0; i < frames; ++i) {
        out.push_back(ToS16(left[i * stride]));
        out.push_back(ToS16(right[i * stride]));
      }
      return;
    }

    if (!has_prev_) {
      prev_l_ = left[0];
      prev_r_ = right[0];
      has_prev_ = true;
    }

    // pos_ is where the next output frame falls, in input frames relative to
    // this block's frame 0. It can sit in (-1, 0): between the last frame of
    // the previous block (prev_*) and the first of this one.
    const double step = rate_ / kOutputRate;
    const double last = static_cast<double>(frames - 1);
    out.reserve(out.size() +
                static_cast<size_t>(static_cast<double>(frames) / step + 2.0) * 2);
    while (pos_ <= last) {
      const double base = std::floor(pos_);
      const float frac = static_cast<float>(pos_ - base);
      const ptrdiff_t idx = static_cast<ptrdiff_t>(base);
      const float al = idx < 0 ? prev_l_ : left[static_cast<size_t>(idx) * stride];
      const float ar = idx < 0 ? prev_r_ : right[static_cast<size_t>(idx) * stride];
      // idx + 1 only runs past the block when pos_ lands exactly on the last
      // frame, where frac is 0 and the second point is not used.
      const size_t next = static_cast<size_t>(idx + 1);
      const float bl = next < frames ? left[next * stride] : al;
      const float br = next < frames ? right[next * stride] : ar;
      out.push_back(ToS16(al + (bl - al) * frac));
      out.push_back(ToS16(ar + (br - ar) * frac));
      pos_ += step;
    }
    prev_l_ = left[(frames - 1) * stride];
    prev_r_ = right[(frames - 1) * stride];
    pos_ -= static_cast<double>(frames);
  }

 private:
  double rate_ = 0.0;
  double pos_ = 0.0;
  float prev_l_ = 0.0f;
  float prev_r_ = 0.0f;
  bool has_prev_ = false;
};

}  // namespace mac_app_audio
