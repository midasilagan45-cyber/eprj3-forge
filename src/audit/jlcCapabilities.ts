export interface JlcManufacturingProfile {
  id: string;
  label: string;
  layers: number;
  copperOz: number;
  minTrackWidthMm: number;
  minClearanceMm: number;
  minViaHoleMm: number;
  minViaDiameterMm: number;
  minAnnularRingMm: number;
  minBoardEdgeClearanceMm: number;
  dielectricHeightMm: number;
  er: number;
}

/**
 * Published JLCPCB standard manufacturing capability profiles.
 */
export const JLC_PROFILES: Record<string, JlcManufacturingProfile> = {
  "jlc-2layer-1oz": {
    id: "jlc-2layer-1oz",
    label: "JLCPCB 2-Layer 1oz Standard FR4 (1.6mm)",
    layers: 2,
    copperOz: 1,
    minTrackWidthMm: 0.127, // 5 mil
    minClearanceMm: 0.127,  // 5 mil
    minViaHoleMm: 0.30,
    minViaDiameterMm: 0.45,
    minAnnularRingMm: 0.075,
    minBoardEdgeClearanceMm: 0.30,
    dielectricHeightMm: 1.52,
    er: 4.5,
  },
  "jlc-2layer-2oz": {
    id: "jlc-2layer-2oz",
    label: "JLCPCB 2-Layer 2oz Heavy Copper FR4 (1.6mm)",
    layers: 2,
    copperOz: 2,
    minTrackWidthMm: 0.203, // 8 mil
    minClearanceMm: 0.203,  // 8 mil
    minViaHoleMm: 0.30,
    minViaDiameterMm: 0.50,
    minAnnularRingMm: 0.10,
    minBoardEdgeClearanceMm: 0.30,
    dielectricHeightMm: 1.46,
    er: 4.5,
  },
  "jlc-4layer-1oz": {
    id: "jlc-4layer-1oz",
    label: "JLCPCB 4-Layer 1oz JLC04161H-7628 Stackup (1.6mm)",
    layers: 4,
    copperOz: 1,
    minTrackWidthMm: 0.09, // 3.5 mil
    minClearanceMm: 0.09,  // 3.5 mil
    minViaHoleMm: 0.20,
    minViaDiameterMm: 0.40,
    minAnnularRingMm: 0.075,
    minBoardEdgeClearanceMm: 0.30,
    dielectricHeightMm: 0.2104, // JLC 7628 prepreg outer-to-L2
    er: 4.6,
  },
  "jlc-6layer-1oz": {
    id: "jlc-6layer-1oz",
    label: "JLCPCB 6-Layer 1oz JLC06161H-3313 Stackup (1.6mm)",
    layers: 6,
    copperOz: 1,
    minTrackWidthMm: 0.09,
    minClearanceMm: 0.09,
    minViaHoleMm: 0.20,
    minViaDiameterMm: 0.40,
    minAnnularRingMm: 0.075,
    minBoardEdgeClearanceMm: 0.30,
    dielectricHeightMm: 0.0994, // JLC 3313 prepreg
    er: 4.1,
  },
};

export function selectJlcProfile(
  copperLayerCount: number,
  copperOz: number,
  overrideId?: string
): JlcManufacturingProfile {
  if (overrideId && JLC_PROFILES[overrideId]) {
    return JLC_PROFILES[overrideId]!;
  }
  if (copperLayerCount >= 6) return JLC_PROFILES["jlc-6layer-1oz"]!;
  if (copperLayerCount >= 4) return JLC_PROFILES["jlc-4layer-1oz"]!;
  if (copperOz >= 2) return JLC_PROFILES["jlc-2layer-2oz"]!;
  return JLC_PROFILES["jlc-2layer-1oz"]!;
}
