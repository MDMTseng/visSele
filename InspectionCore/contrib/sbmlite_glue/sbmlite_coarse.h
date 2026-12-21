#pragma once
// sbm-lite's headers include "sbmlite_coarse.h", which upstream keeps in a board
// branch of shape_based_matching (ct/riscv-opt) next to a second line2Dup. This
// core already links its own line2Dup, and two of them in one exe would define
// the same line2Dup::Template twice. sbm-lite needs only three things from that
// header: the shared Template / Feature structs (ours are the same), a timing
// struct, and a reference scorer it calls ONLY under LITE_RESPONSE_LUT=0 or
// LITE_RESPONSE_CHECK=1. So the scorer is a stub that refuses instead of
// answering wrongly.
#include "line2Dup.h"
#include <stdexcept>
namespace line2Dup { namespace base {
struct LiteCoarseTiming { double gradient = 0, spread = 0, response = 0, similarity = 0; };
class LiteCoarse {
public:
  void prepare(const cv::Mat &, float, int, int, LiteCoarseTiming &) { no(); }
  void score(const Template &, cv::Mat &, LiteCoarseTiming &) const { no(); }
  int  scoreAt(const Template &, int, int) const { no(); return 0; }
private:
  static void no() { throw std::runtime_error("sbm-lite: LITE_RESPONSE_LUT=0 / LITE_RESPONSE_CHECK are not available in this build"); }
};
}}
