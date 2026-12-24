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
 * Published JLCPCB manufacturing capability profiles.
 *
 * Sources (retrieved 2026-12-24):
 * - https://jlcpcb.com/capabilities/pcb-capabilities
 *     Min. track width / spacing, 1 oz: 1-2 layer 0.10/0.10 mm (4/4 mil); multilayer 0.09/0.09 mm (3.5/3.5 mil)
 *     Min. track width / spacing, 2 oz: 2-layer 0.16/0.16 mm (6.5/6.5 mil); multilayer 0.15/0.15 mm
 *     Min. via hole / via diameter: 0.15/0.25 mm (0.10/0.20 mm only for boards <= 1.0 mm, ENIG/OSP)
 *     Via diameter should be >= via hole + 0.10 mm (0.15 mm preferred)  => via annular ring >= 0.05 mm
 *     Copper clearance from routed board edge: >= 0.20 mm (V-cut edge: >= 0.40 mm)
 * - https://jlcpcb.com/impedance
 *     Prepreg Er: 7628 = 4.4, 3313 = 4.1, 1080 = 3.91, 2116 = 4.16; core Er = 4.6
 *     JLC04161H-7628: L1-L2 prepreg 7628 x1 = 0.2104 mm
 *     JLC06161H-3313: L1-L2 prepreg 3313 x1 = 0.0994 mm
 *   2-layer 1.6 mm: core = 1.6 - 2 x 0.0348 (1 oz) = 1.530 mm; 2 oz outer copper 0.0696 mm => 1.461 mm.
 *
 * These are absolute manufacturing minima. They are not design recommendations; designers
 * normally keep margin above them (e.g. JLCPCB recommends >= 0.2 mm via hole).
 */
export const JLC_CAPABILITY_SOURCES = {
  capabilities: "https://jlcpcb.com/capabilities/pcb-capabilities",
  impedanceStackup: "https://jlcpcb.com/impedance",
} as const;

export const JLC_PROFILES: Record<string, JlcManufacturingProfile> = {
  "jlc-2layer-1oz": {
    id: "jlc-2layer-1oz",
    label: "JLCPCB 2-Layer 1oz Standard FR4 (1.6mm)",
    layers: 2,
    copperOz: 1,
    minTrackWidthMm: 0.10, // 4 mil
    minClearanceMm: 0.10, // 4 mil
    minViaHoleMm: 0.15,
    minViaDiameterMm: 0.25,
    minAnnularRingMm: 0.05, // (0.25 - 0.15) / 2; via diameter >= hole + 0.10 mm
    minBoardEdgeClearanceMm: 0.20, // routed edge
    dielectricHeightMm: 1.5304, // 1.6 - 2 * 0.0348
    er: 4.6, // JLCPCB core Er
  },
  "jlc-2layer-2oz": {
    id: "jlc-2layer-2oz",
    label: "JLCPCB 2-Layer 2oz Heavy Copper FR4 (1.6mm)",
    layers: 2,
    copperOz: 2,
    minTrackWidthMm: 0.16, // 6.5 mil
    minClearanceMm: 0.16, // 6.5 mil
    minViaHoleMm: 0.15,
    minViaDiameterMm: 0.25,
    minAnnularRingMm: 0.05,
    minBoardEdgeClearanceMm: 0.20,
    dielectricHeightMm: 1.4608, // 1.6 - 2 * 0.0696
    er: 4.6,
  },
  "jlc-4layer-1oz": {
    id: "jlc-4layer-1oz",
    label: "JLCPCB 4-Layer 1oz JLC04161H-7628 Stackup (1.6mm)",
    layers: 4,
    copperOz: 1,
    minTrackWidthMm: 0.09, // 3.5 mil
    minClearanceMm: 0.09, // 3.5 mil
    minViaHoleMm: 0.15,
    minViaDiameterMm: 0.25,
    minAnnularRingMm: 0.05,
    minBoardEdgeClearanceMm: 0.20,
    dielectricHeightMm: 0.2104, // JLC04161H-7628 prepreg L1->L2
    er: 4.4, // 7628 prepreg Er
  },
  "jlc-6layer-1oz": {
    id: "jlc-6layer-1oz",
    label: "JLCPCB 6-Layer 1oz JLC06161H-3313 Stackup (1.6mm)",
    layers: 6,
    copperOz: 1,
    minTrackWidthMm: 0.09,
    minClearanceMm: 0.09,
    minViaHoleMm: 0.15,
    minViaDiameterMm: 0.25,
    minAnnularRingMm: 0.05,
    minBoardEdgeClearanceMm: 0.20,
    dielectricHeightMm: 0.0994, // JLC06161H-3313 prepreg L1->L2
    er: 4.1, // 3313 prepreg Er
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
