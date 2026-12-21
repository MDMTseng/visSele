// Built when contrib/licheerv-vision is not checked out (it is a private repo):
// the def option then reports itself as unavailable instead of breaking the build.
#include "LiteLocator.h"
struct LiteLocator::Impl {};
LiteLocator::LiteLocator() {}
LiteLocator::~LiteLocator() {}
bool LiteLocator::available() { return false; }
bool LiteLocator::teach(const cv::Mat &, const cv::Mat &, cv::Point2f, const Options &, std::string &err)
{ err = "this build has no sbm-lite"; return false; }
bool LiteLocator::locate(const cv::Mat &, std::vector<Pose> &, std::string &err) const
{ err = "this build has no sbm-lite"; return false; }
std::string LiteLocator::describe() const { return "unavailable"; }
