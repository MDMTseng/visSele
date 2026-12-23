#include "EdgeSelect.h"
#include <math.h>
#include <string.h>
#include <vector>
#include <algorithm>

int edge_method_from_string(const char *s)
{
  if (!s) return EdgeSelectParams::STRONGEST;
  if (!strcmp(s, "first"))  return EdgeSelectParams::FIRST;
  if (!strcmp(s, "last"))   return EdgeSelectParams::LAST;
  if (!strcmp(s, "middle")) return EdgeSelectParams::MIDDLE;
  if (!strcmp(s, "nth"))    return EdgeSelectParams::NTH;
  return EdgeSelectParams::STRONGEST;
}
int edge_polarity_from_string(const char *s)
{
  if (!s) return EdgeSelectParams::ANY;
  if (!strcmp(s, "rising"))  return EdgeSelectParams::RISING;
  if (!strcmp(s, "falling")) return EdgeSelectParams::FALLING;
  return EdgeSelectParams::ANY;
}

// Candidates as whole humps, for the centroid rule. Strongest first, each hump
// claims every neighbour of the same sign down to `share` of its own peak, so
// noise ripples on one flat top are one candidate and not several -- counted
// separately they would shift first/nth and read as competing edges.
//
// A hump still above the cut where the usable profile ends is cut off, and the
// centroid of half a hump is a wrong position with nothing to show for it. It
// is dropped: a missed caliper is visible, a shifted one is not.
struct EdgeHump { float pos, strength, signedV; };
static void edge_humps(const float *g, int n, const EdgeSelectParams &p, float floor_,
                       float share, const unsigned char *usable, std::vector<EdgeHump> &out)
{
  auto ends = [&](int i) { return i < 0 || i >= n || (usable && !usable[i]); };
  std::vector<int> top;
  for (int i = 1; i < n - 1; i++)
  {
    if (p.polarity == EdgeSelectParams::RISING  && g[i] <= 0) continue;
    if (p.polarity == EdgeSelectParams::FALLING && g[i] >= 0) continue;
    const float a = fabsf(g[i - 1]), b = fabsf(g[i]), c = fabsf(g[i + 1]);
    if (b > floor_ && b >= a && b >= c && (b > a || b > c)) top.push_back(i);
  }
  std::stable_sort(top.begin(), top.end(), [&](int a, int b) { return fabsf(g[a]) > fabsf(g[b]); });
  std::vector<char> taken(n, 0);
  for (int t : top)
  {
    if (taken[t]) continue;
    const float sgn = g[t] > 0 ? 1.0f : -1.0f, peak = fabsf(g[t]), cut = share * peak;
    int l = t, r = t;
    while (l > 0     && !taken[l - 1] && g[l - 1] * sgn > cut) l--;
    while (r < n - 1 && !taken[r + 1] && g[r + 1] * sgn > cut) r++;
    // Weighted by the height ABOVE the cut, so a sample entering or leaving at
    // the cut carries no weight and the position does not step.
    double sw = 0, sx = 0;
    for (int i = l; i <= r; i++)
    {
      const double w = g[i] * sgn - cut;
      sw += w; sx += w * i; taken[i] = 1;
    }
    if (ends(l - 1) || ends(r + 1) || !(sw > 0)) continue;
    out.push_back({ (float)(sx / sw), peak, g[t] });
  }
  std::sort(out.begin(), out.end(), [](const EdgeHump &a, const EdgeHump &b) { return a.pos < b.pos; });
}

bool edge_select(const float *g, int n, const EdgeSelectParams &p,
                 float *outPos, float *outStrength, EdgeSelectInfo *outInfo,
                 const unsigned char *usable)
{
  if (outInfo) *outInfo = EdgeSelectInfo();
  if (!g || n < 3) return false;

  // adaptive noise floor: a real peak must exceed a fraction of the profile's
  // max gradient (rejects flat regions and noise that would otherwise register
  // as spurious "peaks", e.g. boundary zeros).
  float gmax = 0;
  for (int i = 0; i < n; i++) { float a = fabsf(g[i]); if (a > gmax) gmax = a; }
  float floor_ = p.min_strength;
  float adaptive = (p.rel_strength > 0 ? p.rel_strength : 0.f) * gmax;
  if (adaptive > floor_) floor_ = adaptive;
  if (gmax <= 0) return false;

  struct Peak { float pos; float strength; float signedV; float sharp; };
  std::vector<Peak> peaks;
  const float share = edge_effective_centroid(p);
  if (share > 0)
  {
    std::vector<EdgeHump> humps;
    edge_humps(g, n, p, floor_, share, usable, humps);
    // sharp = 1: the curvature at the top of a hump says nothing about how well
    // its centroid is placed, so it must not discount the caliper's weight.
    for (const EdgeHump &h : humps) peaks.push_back({ h.pos, h.strength, h.signedV, 1.0f });
  }
  else for (int i = 1; i < n - 1; i++)
  {
    float gi = g[i];
    // polarity gate
    if (p.polarity == EdgeSelectParams::RISING  && gi <= 0) continue;
    if (p.polarity == EdgeSelectParams::FALLING && gi >= 0) continue;
    float a = fabsf(g[i - 1]), b = fabsf(gi), c = fabsf(g[i + 1]);
    if (!(b >= a && b >= c && (b > a || b > c))) continue; // strict local max of |grad|
    if (b <= floor_) continue;
    // also require the neighbors share polarity-ish (avoid noise spikes): allow
    float denom = (a - 2 * b + c);
    float delta = (denom != 0) ? 0.5f * (a - c) / denom : 0.0f;
    if (delta < -1) delta = -1; if (delta > 1) delta = 1;
    // normalized peak sharpness: curvature |a-2b+c| relative to peak height. A crisp
    // edge has a tight gradient bump (neighbors << peak -> ~2); a blurry one ~0.
    float sharp = (b > 0) ? (-denom / b) : 0.0f; if (sharp < 0) sharp = 0;
    peaks.push_back({ (float)i + delta, b, gi, sharp });
  }
  if (peaks.empty()) return false;

  int sel = 0;
  switch (p.method)
  {
    case EdgeSelectParams::FIRST:  sel = 0; break;
    case EdgeSelectParams::LAST:   sel = (int)peaks.size() - 1; break;
    case EdgeSelectParams::MIDDLE: sel = (int)peaks.size() / 2; break;
    case EdgeSelectParams::NTH:    sel = std::min(std::max(p.nth, 0), (int)peaks.size() - 1); break;
    case EdgeSelectParams::STRONGEST:
    default:
    {
      sel = 0; float best = peaks[0].strength;
      for (int k = 1; k < (int)peaks.size(); k++) if (peaks[k].strength > best) { best = peaks[k].strength; sel = k; }
      break;
    }
  }
  if (outPos) *outPos = peaks[sel].pos;
  if (outStrength) *outStrength = peaks[sel].strength;
  if (outInfo)
  {
    float runnerUp = 0;
    for (int k = 0; k < (int)peaks.size(); k++)
      if (k != sel && peaks[k].strength > runnerUp) runnerUp = peaks[k].strength;
    outInfo->strength = peaks[sel].strength;
    outInfo->runnerUp = runnerUp;
    outInfo->signedStrength = peaks[sel].signedV;
    outInfo->peakCount = (int)peaks.size();
    outInfo->sharpness = peaks[sel].sharp;
  }
  return true;
}
