// A single authorized line per fixture product. Keep public IDs distinct from local selection keys.
export function catalogItem(id, meter, amount, kind = "video", preview = false) {
  const unit = meter === "seconds" ? "second" : "count"
  const pricing = { currency: "CNY", call_disabled: false, groups: [{
    status: "ready", specifications: [{
      id: "720p", condition: "true", parameters: {resolution: "720p"},
      prices: [{meter, unit, unit_quantity: 1, amount: String(amount)}]
    }]
  }] }
  if (kind !== "video") return {id, kind, pricing}
  const seconds = Array.from({length: 27}, (_, i) => i + 4)
  const units = Math.round(amount * 1000)
  const line = {
    number: 1, code: unit + "@A", unit,
    canvas: {seconds, default_seconds: 6, default_resolution: "720p", resolutions: ["720p"], ratios: ["16:9"], media: {images: 9}},
    canvas_check: {max_prompt_chars: 12000, media_cap: 9, image_required: false, fidelity_version: 1},
    prompt_rule: {unit: "codepoints", max_chars: 12000},
    constraints: {frames: [], audio_requires: []},
    pricing: {
      ...pricing, preview,
      rate_bands: {"720p": [{first: 4, last: 30, unit, units}]},
      duration_units: {"720p": Object.fromEntries(seconds.map(s => [s, unit === "second" ? s * units : units]))}
    }
  }
  return {id, kind, pricing: {...pricing, lines: [line]}}
}
