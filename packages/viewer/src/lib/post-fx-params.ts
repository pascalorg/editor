// A mild mid-gray contrast and saturation lift separates surfaces before the
// output transform. Saved project looks can turn it off.
export const GRADE_PARAMS = {
  contrast: 1.05,
  saturation: 1.1,
}

// SSGI parameters for the snapshot pipeline's ambient occlusion.
export const SSGI_PARAMS = {
  enabled: true,
  sliceCount: 1,
  stepCount: 4,
  radius: 1,
  expFactor: 1.5,
  thickness: 0.5,
  backfaceLighting: 0.5,
  aoIntensity: 1.5,
  giIntensity: 0,
  useLinearThickness: false,
  useScreenSpaceSampling: true,
  useTemporalFiltering: false,
}
