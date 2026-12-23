#ifndef EDGE_SELECT_H
#define EDGE_SELECT_H

// Extensible sub-pixel edge selector for primitive locating. Replaces the old
// single "centroid of the gradient profile" (which lands between peaks on
// non-standard edges) with explicit peak detection + selection rule + polarity.
//
// Given a gradient profile along a scan ray, it finds the candidate gradient
// PEAKS (local maxima of |grad|) of the requested polarity and picks ONE by a
// configurable rule. Sub-pixel position comes from a parabola at the chosen
// peak. Designed to grow: add a Method enum value + a case in edge_select.
//
// Backward-compat: on a clean symmetric step edge there is a single peak whose
// location equals the gradient centroid, so STRONGEST matches the old result;
// only non-standard (multi/asymmetric) edges change (where the old was wrong).

struct EdgeSelectParams
{
  enum Method { STRONGEST = 0, FIRST, LAST, MIDDLE, NTH };
  enum Polarity { ANY = 0, RISING, FALLING }; // RISING = dark->light (grad>0)
  int method = STRONGEST;
  int polarity = ANY;
  int nth = 0;            // index for NTH (0-based, clamped)
  float min_strength = 0; // ignore peaks weaker than this (|grad|)
  // The floor is the LARGER of min_strength and rel_strength * (strongest
  // |grad| in the profile). 0.15 is what the selector always did, silently;
  // it moves with whatever enters the window, so a measured min_strength
  // sets this to 0 to make the floor absolute. See EdgeProfileView.jsx.
  float rel_strength = 0.15f;
  // Across-edge Gaussian on the intensity profile before differencing, in
  // px. 0 = none (the historical behaviour). A wide soft edge splits into
  // several adjacent gradient maxima without it, and first/nth then pick an
  // edge of the hump rather than its centre.
  float sigma = 0;
  // Distance between the two profile samples that are subtracted, in px.
  // 2 (or anything below) = the plain central difference p[i+1]-p[i-1]. An
  // edge blurred over many pixels answers that with a low plateau whose
  // maximum is wherever the noise says; differencing across the blur instead
  // makes one tall hump. The response is a sum, not an average, so
  // min_strength has to be set again after changing this.
  float span = 0;
  // 0 = parabola through the strongest sample. >0 = the centroid of the whole
  // hump, down to this share of its peak. A span above 2 always uses it
  // (EDGE_SPAN_CENTROID if unset): a sharp step differenced across a wide span
  // is a flat top, and a parabola through equal samples has no vertex.
  float centroid = 0;
};

#define EDGE_SPAN_MIN       2.0f
#define EDGE_SPAN_MAX       64.0f
#define EDGE_CENTROID_MAX   0.95f
#define EDGE_SPAN_CENTROID  0.3f

// The centroid share the selector really uses; 0 = parabola.
static inline float edge_effective_centroid(const EdgeSelectParams &p)
{
  if (p.centroid > 0) return p.centroid < EDGE_CENTROID_MAX ? p.centroid : EDGE_CENTROID_MAX;
  return (p.span > EDGE_SPAN_MIN) ? EDGE_SPAN_CENTROID : 0.0f;
}

// Extra characteristics of the chosen edge, for quality/abnormality checks
// (e.g. anchor/datum validation). Filled when an EdgeSelectInfo* is passed.
struct EdgeSelectInfo
{
  float strength = 0;       // chosen peak |grad| (== outStrength)
  float runnerUp = 0;       // 2nd-strongest peak |grad| among all candidates (0 if none)
  float signedStrength = 0; // signed grad at the chosen peak (>0 rising, <0 falling)
  int   peakCount = 0;      // # candidate peaks of the requested polarity
  float sharpness = 0;      // normalized peak curvature |a-2b+c|/b (~0 blurry .. ~2 crisp)
  // ambiguity ratio = runnerUp/strength in [0,1]; closer to 1 = more ambiguous.
};

// signedGrad[n] = signed intensity gradient along the ray. Returns true and the
// sub-pixel peak position (in [0,n-1]) + its |grad| strength, or false if no
// matching peak. quality is the peak strength (higher = sharper/cleaner).
// usable (optional, centroid rule only): 0 where no gradient could be taken; a
// hump that runs into such a sample is cut off and is not a candidate.
// outInfo (optional) receives runner-up/polarity/peak-count for abnormality checks.
bool edge_select(const float *signedGrad, int n, const EdgeSelectParams &p,
                 float *outPos, float *outStrength, EdgeSelectInfo *outInfo = nullptr,
                 const unsigned char *usable = nullptr);

// Map config strings (for def parsing).
int edge_method_from_string(const char *s);   // "strongest"/"first"/"last"/"middle"/"nth"
int edge_polarity_from_string(const char *s); // "any"/"rising"/"falling"

#endif
