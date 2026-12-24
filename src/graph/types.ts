/**
 * Unified semantic hardware graph types extracted from .eprj3 projects.
 * All PCB coordinates are stored in mil (1 mil = 0.0254 mm) alongside mm helpers.
 */

export const MIL_TO_MM = 0.0254;
export const MM_TO_MIL = 1 / 0.0254;

export interface BBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface ComponentNode {
  id: string;
  designator: string;
  uniqueId: string;
  deviceName: string;
  deviceUuid: string;
  footprintUuid: string;
  value: string;
  lcscPart: string;
  manufacturer: string;
  mpn: string;
  x: number;
  y: number;
  angle: number;
  layerId: number;
  locked: boolean;
  domain: "SCH" | "PCB";
  sourceDoc: string;
  attrs: Record<string, string>;
  pins: PinRef[];
}

export interface PinRef {
  padNum: string;
  padEleId: string;
  netName: string;
  x?: number;
  y?: number;
}

export interface TrackSegment {
  id: string;
  netName: string;
  layerId: number;
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  widthMil: number;
  widthMm: number;
  lengthMil: number;
  lengthMm: number;
  locked: boolean;
  sourceDoc: string;
}

export interface ViaNode {
  id: string;
  netName: string;
  x: number;
  y: number;
  diameterMil: number;
  holeDiameterMil: number;
  annularRingMil: number;
  startLayerId: number;
  endLayerId: number;
  locked: boolean;
  sourceDoc: string;
}

export interface PadNode {
  id: string;
  componentId?: string;
  designator?: string;
  netName: string;
  layerId: number;
  num: string;
  x: number;
  y: number;
  widthMil: number;
  heightMil: number;
  holeDiameterMil: number;
  plated: boolean;
  padType: string;
  sourceDoc: string;
}

export interface PourZone {
  id: string;
  name: string;
  netName: string;
  layerId: number;
  bbox: BBox;
  keepIsland: boolean;
  sourceDoc: string;
}

export interface LayerInfo {
  layerId: number;
  layerType: string;
  layerName: string;
  use: boolean;
  thicknessMm?: number;
  material?: string | null;
  permittivity?: number | null;
}

export interface NetNode {
  name: string;
  isPower: boolean;
  isGround: boolean;
  isDifferential: boolean;
  differentialName: string | null;
  equalLengthGroup: string | null;
  componentPins: Array<{ designator: string; componentId: string; padNum: string }>;
  trackIds: string[];
  viaIds: string[];
  padIds: string[];
  pourIds: string[];
  totalTrackLengthMm: number;
  minTrackWidthMm: number;
  maxTrackWidthMm: number;
}

export interface BoardOutline {
  bboxMil: BBox;
  widthMm: number;
  heightMm: number;
  areaCm2: number;
  found: boolean;
}

export interface DesignRuleSummary {
  templateName: string;
  copperThicknessOz: number;
  minTrackWidthMm: number;
  minClearanceMm: number;
  minViaHoleMm: number;
  minViaDiameterMm: number;
}

export interface SemanticHardwareGraph {
  projectName: string;
  rootDir: string;
  schComponents: ComponentNode[];
  pcbComponents: ComponentNode[];
  tracks: TrackSegment[];
  vias: ViaNode[];
  pads: PadNode[];
  pours: PourZone[];
  layers: LayerInfo[];
  copperLayerCount: number;
  nets: Map<string, NetNode>;
  boardOutline: BoardOutline;
  designRules: DesignRuleSummary;
  stats: {
    schComponentCount: number;
    pcbComponentCount: number;
    netCount: number;
    trackCount: number;
    viaCount: number;
    padCount: number;
    pourCount: number;
    totalTrackLengthMm: number;
    estimatedRawTokens: number;
    buildDurationMs: number;
  };
}
