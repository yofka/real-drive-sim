export type RoadCategory = 'residential' | 'shopping' | 'arterial' | 'school_zone' | 'drill';

export type VehicleClassId = 'kei' | 'compact' | 'minivan';

export interface VehicleSpec {
  id: VehicleClassId;
  name: string;
  subtitle: string;
  width: number; // meters
  length: number; // meters
  wheelbase: number; // meters
  minTurnRadius: number; // meters
  maxSteerAngle: number; // radians
  eyeHeight: number; // meters
  hoodLength: number; // meters from eye
  maxAccel: number; // m/s^2
  maxBrake: number; // m/s^2
}

export const VEHICLE_SPECS: Record<VehicleClassId, VehicleSpec> = {
  kei: {
    id: 'kei',
    name: '軽自動車',
    subtitle: '幅 1.48m・小回り◎（N-BOX / タント級）',
    width: 1.48,
    length: 3.4,
    wheelbase: 2.45,
    minTurnRadius: 4.5,
    maxSteerAngle: 0.62,
    eyeHeight: 1.28,
    hoodLength: 1.35,
    maxAccel: 2.8,
    maxBrake: 7.4,
  },
  compact: {
    id: 'compact',
    name: 'コンパクトカー',
    subtitle: '幅 1.70m・標準（ヤリス / フィット級）',
    width: 1.7,
    length: 4.15,
    wheelbase: 2.58,
    minTurnRadius: 5.0,
    maxSteerAngle: 0.58,
    eyeHeight: 1.22,
    hoodLength: 1.65,
    maxAccel: 3.2,
    maxBrake: 7.8,
  },
  minivan: {
    id: 'minivan',
    name: 'ミニバン',
    subtitle: '幅 1.80m・送迎定番（ノア / セレナ級）',
    width: 1.8,
    length: 4.72,
    wheelbase: 2.85,
    minTurnRadius: 5.5,
    maxSteerAngle: 0.55,
    eyeHeight: 1.42,
    hoodLength: 1.75,
    maxAccel: 2.9,
    maxBrake: 7.5,
  },
};

export interface GeoPoint {
  lat: number;
  lng: number;
}

export interface RouteSample {
  s: number; // cumulative meters along route
  lat: number;
  lng: number;
  x: number; // local meters east (+X)
  y: number; // elevation meters relative to route start
  z: number; // local meters south (+Z in Three.js right-handed ENU->XZ)
  heading: number; // radians, 0 = -Z (North), +PI/2 = +X (East)
  grade: number; // road slope dy/ds (+ uphill, - downhill; e.g. 0.06 = 6% uphill)
  roadWidth: number; // total paved carriageway width in meters
  lanes: number; // total lanes (same-direction lanes when oneway=true, both directions when oneway=false)
  speedLimit: number; // km/h
  category: RoadCategory;
  yellowCenterLine: boolean;
  hasSidewalk: boolean;
  curvature: number;
  /** True when this segment lies on a real OSM oneway=yes carriageway (all lanes travel forward) */
  oneway?: boolean;
  /** Parsed OSM turn:lanes per drivable lane from left to right (e.g. ['through', 'through', 'right']) */
  turnLanes?: string[];
  /** OSM road name tag (e.g. '新横浜通り') */
  roadName?: string;
}

export type FeatureKind =
  | 'traffic_signal'
  | 'stop_sign'
  | 'crosswalk'
  | 'school_zone'
  | 'narrow_section'
  | 'turn_left'
  | 'turn_right'
  | 'parking_target';

export interface RouteFeature {
  id: string;
  kind: FeatureKind;
  s: number;
  lat: number;
  lng: number;
  x: number;
  y?: number;
  z: number;
  heading: number;
  grade?: number;
  label: string;
  description?: string;
  crossRoadAngle?: number;
  /** Optional real OSM intersection name (e.g. "泉町", "松本町") */
  junctionName?: string;
}

export type OsmRoofShape = 'flat' | 'gabled' | 'hipped' | 'pyramidal' | 'skillion' | 'dome';

export type BuildingKind =
  | 'house'
  | 'apartment'
  | 'office'
  | 'shop'
  | 'convenience'
  | 'school'
  | 'hospital'
  | 'warehouse'
  | 'temple'
  | 'canopy'
  | 'wall';

export interface BuildingFootprint {
  id: string;
  x: number;
  y?: number;
  z: number;
  width: number;
  depth: number;
  height: number;
  rotation: number;
  kind: BuildingKind;
  colorSeed: number;
  /** Optional real OSM building outline offsets (meters relative to x, z) for extruded 3D footprints */
  polygon?: Array<{ x: number; z: number }>;
  /** Background 2nd/3rd-row block (uses lightweight single-box mesh for smooth FPS) */
  isBackground?: boolean;
  /** True when derived from real OSM data (vs procedurally filled) */
  isOsm?: boolean;
  /** OSM Simple 3D Buildings roof & facade metadata */
  roofShape?: OsmRoofShape;
  roofHeight?: number;
  roofColor?: string;
  wallColor?: string;
  wallMaterial?: string;
  /** Base clearance above ground in meters (e.g. building:part setback or gas station canopy) */
  minHeight?: number;
}

export type OsmStructureKind =
  | 'bridge'
  | 'footbridge'
  | 'railway'
  | 'railway_elevated'
  | 'level_crossing'
  | 'retaining_wall'
  | 'wall'
  | 'hedge'
  | 'fence'
  | 'power_tower'
  | 'chimney'
  | 'water_tower'
  | 'torii';

export interface OsmStructure {
  id: string;
  kind: OsmStructureKind;
  /** Polyline vertices in local XZ meters (or single anchor point for point landmarks) */
  points: Array<{ x: number; y?: number; z: number }>;
  width?: number;
  height?: number;
  elevationOffset?: number;
  heading?: number;
}

export type OsmLandAreaKind = 'water' | 'park' | 'forest' | 'pitch' | 'parking';

export interface OsmLandArea {
  id: string;
  kind: OsmLandAreaKind;
  x: number;
  y?: number;
  z: number;
  polygon: Array<{ x: number; z: number }>;
}

export interface OsmTree {
  x: number;
  y?: number;
  z: number;
  height: number;
  kind: 'broadleaf' | 'conifer';
}

export type PlateauFeatureType = 'bldg' | 'brid' | 'frn' | 'veg';

export interface PlateauDatasetRef {
  muniCode: string;
  muniName?: string;
  featureType: PlateauFeatureType;
  tilesetUrl: string;
  spec: string;
  lod: 'maxlod2' | 'maxlod3' | 'lod1';
}

export interface RouteChapter {
  id: string;
  title: string;
  subtitle: string;
  startS: number;
  endS: number;
  estimatedMinutes: number;
}

export interface SurroundingRoadWay {
  id: string;
  name?: string;
  category: RoadCategory;
  roadWidth: number;
  lanes: number;
  oneway: boolean;
  yellowCenterLine: boolean;
  hasSidewalk: boolean;
  /** True when this way is the parallel opposite carriageway of our oneway dual-carriageway */
  isOppositeCarriageway?: boolean;
  points: Array<{ x: number; y: number; z: number }>;
}

export interface IntersectionArm {
  /** Outgoing world azimuth in radians (0 = -Z North, +PI/2 = +X East) radiating away from junction center */
  heading: number;
  /** Full drivable asphalt width of this arm (meters) */
  roadWidth: number;
  lanes: number;
  oneway: boolean;
  /** Role of this arm relative to the ego route */
  role: 'ego_in' | 'ego_out' | 'cross';
}

export interface IntersectionCluster {
  id: string;
  /** Arc length s along ego route */
  s: number;
  x: number;
  y: number;
  z: number;
  /** Ego approach heading entering the junction (radians) */
  approachHeading: number;
  /** Ego grade at the junction for pitch alignment */
  grade: number;
  /** Optional real OSM junction name (e.g. "泉町") */
  name?: string;
  hasSignal: boolean;
  hasCrosswalk: boolean;
  /** True when the ego route turns right or has a right-turn lane at this signal */
  hasRightTurnArrow?: boolean;
  /** Index into RouteData.features for synchronized signal timing */
  signalFeatureIndex?: number;
  /** Extra width to the right (meters) when a separated opposite carriageway passes through this junction */
  dualExtraRight?: number;
  /** Radiating arms sorted clockwise by heading (real OSM angles & widths) */
  arms: IntersectionArm[];
  /** Characteristic plaza clearance radius (meters) */
  plazaRadius: number;
}

export interface RouteData {
  id: string;
  name: string;
  source: 'osm' | 'preset_commute' | 'drill_narrow' | 'drill_pickup';
  origin: GeoPoint;
  /** Real orthometric elevation (meters above sea level) at route origin for DEM & PLATEAU alignment */
  originElevationMeters?: number;
  startLabel: string;
  endLabel: string;
  totalLengthMeters: number;
  estimatedMinutes: number;
  samples: RouteSample[];
  features: RouteFeature[];
  buildings: BuildingFootprint[];
  surroundingRoads?: SurroundingRoadWay[];
  intersections?: IntersectionCluster[];
  osmStructures?: OsmStructure[];
  osmLandAreas?: OsmLandArea[];
  osmTrees?: OsmTree[];
  plateauDatasets?: PlateauDatasetRef[];
  chapters: RouteChapter[];
}

export type TimeOfDay = 'morning' | 'day' | 'dusk' | 'night';
export type WeatherMode = 'clear' | 'cloudy' | 'rain';
export type CoachingMode = 'assist' | 'exam';
export type CameraViewMode = 'cockpit' | 'hood' | 'chase';
export type GearPosition = 'P' | 'R' | 'N' | 'D';

export type SceneryPreset = 'plateau_standard' | 'plateau_ultra' | 'osm_detailed' | 'lightweight';

export interface ScenerySettings {
  preset: SceneryPreset;
  enablePlateauStructures: boolean; // brid (+ frn / veg in ultra)
  plateauTexture: boolean;
  plateauHeightOffset: number; // manual fine-tune in meters
  enableDemTerrain: boolean; // GSI DEM 5m/10m 3D terrain + aerial photo drape
}

export const DEFAULT_SCENERY_SETTINGS: ScenerySettings = {
  preset: 'plateau_standard',
  enablePlateauStructures: true,
  plateauTexture: true,
  plateauHeightOffset: 0,
  enableDemTerrain: true,
};

export type NaviDisplayMode = 'smartphone' | 'carnavi' | 'off';
export type TtsEngineMode = 'browser' | 'irodori';
export type IrodoriTransport = 'ws' | 'rest';

export interface TtsSettings {
  engine: TtsEngineMode;
  irodoriUrl: string;
  irodoriToken: string;
  irodoriTransport: IrodoriTransport;
  instructorVoice: string;
  naviVoice: string;
  instructorStyleEnabled: boolean;
  fallbackToBrowser: boolean;
}

export const DEFAULT_TTS_SETTINGS: TtsSettings = {
  engine: 'browser',
  irodoriUrl: 'http://127.0.0.1:18889',
  irodoriToken: '',
  irodoriTransport: 'ws',
  instructorVoice: '',
  naviVoice: '',
  instructorStyleEnabled: true,
  fallbackToBrowser: true,
};

export interface SimulationConfig {
  vehicleClass: VehicleClassId;
  timeOfDay: TimeOfDay;
  weather: WeatherMode;
  coachingMode: CoachingMode;
  trafficDensity: number; // 0..100
  pedestrianCyclistDensity: number; // 0..100
  hazardFrequency: number; // 0..100
  requirePreDriveRoutine: boolean;
  voiceCoachEnabled: boolean;
  voiceRate: number; // 0.8..1.3
  naviDisplayMode?: NaviDisplayMode;
  naviVoiceEnabled?: boolean;
  naviHeadingUp?: boolean;
  ttsSettings?: TtsSettings;
  scenery?: ScenerySettings;
  autoCameraLookOnSteer: boolean; // default false to prevent motion sickness
  segmentStartS: number;
  segmentEndS: number;
}

export interface WheelCalibration {
  presetName: string;
  gamepadIdMatch: string;
  steerAxis: number;
  steerInvert: boolean;
  steerDeadzone: number;
  steerSensitivity: number; // 0.5..2.0
  steerMaxDegrees: number; // 270..900
  throttleAxis: number;
  throttleInvert: boolean;
  throttleRest: number;
  throttleFull: number;
  brakeAxis: number;
  brakeInvert: boolean;
  brakeRest: number;
  brakeFull: number;
  combinedPedals: boolean;
  buttonLeftBlinker: number;
  buttonRightBlinker: number;
  buttonHazard: number;
  buttonHorn: number;
  buttonLookLeft: number;
  buttonLookRight: number;
  buttonShiftToggle: number;
  buttonCameraToggle: number;
  buttonParkingBrake: number;
  buttonHeadlights: number;
}

export const DEFAULT_WHEEL_CALIBRATION: WheelCalibration = {
  presetName: 'Logicool G29 / G923 標準',
  gamepadIdMatch: '',
  steerAxis: 0,
  steerInvert: false,
  steerDeadzone: 0.03,
  steerSensitivity: 1.0,
  steerMaxDegrees: 900,
  throttleAxis: 2,
  throttleInvert: true,
  throttleRest: 1.0,
  throttleFull: -1.0,
  brakeAxis: 5,
  brakeInvert: true,
  brakeRest: 1.0,
  brakeFull: -1.0,
  combinedPedals: false,
  buttonLeftBlinker: 5,
  buttonRightBlinker: 4,
  buttonHazard: 6,
  buttonHorn: 1,
  buttonLookLeft: 14,
  buttonLookRight: 15,
  buttonShiftToggle: 0,
  buttonCameraToggle: 3,
  buttonParkingBrake: 2,
  buttonHeadlights: 7,
};

export interface ControlInputState {
  steer: number; // -1 (left) .. +1 (right)
  throttle: number; // 0..1
  brake: number; // 0..1
  lookOffset: number; // -1 (left) .. 0 (center) .. +1 (right)
  horn: boolean;
  source: 'wheel' | 'keyboard';
  connectedWheelName: string | null;
}

export interface VehicleState {
  x: number;
  y?: number;
  z: number;
  heading: number; // radians, 0 = -Z (North), +PI/2 = +X (East)
  speed: number; // m/s (signed: negative in R)
  steerAngle: number; // front wheel radians (+ right, - left)
  gear: GearPosition;
  engineOn: boolean;
  seatbeltOn: boolean;
  parkingBrakeOn: boolean;
  headlightsOn: boolean;
  wipersOn: boolean;
  blinker: 'none' | 'left' | 'right' | 'hazard';
  s: number; // route progress meters
  d: number; // lateral offset meters (+ = right of center, - = left of center; Japan left lane is negative d!)
  lateralAccel: number;
  longitudinalAccel: number;
  pitch: number; // nose dive on braking
  roadPitch?: number; // road slope pitch radians (+ uphill, - downhill)
  roadGrade?: number; // road grade dy/ds (0.06 = 6% uphill)
  wheelSteerVisual: number; // steering wheel radians
}

export type AgentKind =
  | 'parked_car'
  | 'parked_truck'
  | 'cyclist'
  | 'pedestrian'
  | 'student'
  | 'oncoming_car'
  | 'lead_car'
  | 'rear_car';

export type PedestrianIntent =
  | 'assertive_cross'
  | 'hesitate_yield'
  | 'hesitate_then_go'
  | 'wait_for_stop';

export type AgentBehaviorState =
  | 'parked'
  | 'cruising'
  | 'swerving_around_parked'
  | 'waiting_crosswalk'
  | 'crossing'
  | 'darting_out'
  | 'hesitating'
  | 'retreating'
  | 'yielded_to_car'
  | 'resuming_cross'
  | 'yielding'
  | 'braking_hard'
  | 'stopped_for_signal'
  | 'turning_conflict';

export interface TrafficAgent {
  id: string;
  kind: AgentKind;
  x: number;
  y?: number;
  z: number;
  heading: number;
  grade?: number;
  s: number;
  d: number; // + right of route center, - left of route center
  speed: number; // m/s
  targetSpeed: number;
  width: number;
  length: number;
  height: number;
  color: string;
  state: AgentBehaviorState;
  pedIntent?: PedestrianIntent;
  homeD?: number;
  /** 0-based lane index within the agent's travel direction (0 = leftmost/curbside lane) */
  laneIndex?: number;
  /** True when oncoming traffic runs on a physically separated opposite carriageway across a median */
  onSeparatedOpposite?: boolean;
  hazardLights: boolean;
  brakeLights: boolean;
  blinker: 'none' | 'left' | 'right';
  triggerS?: number;
  crossDirection?: number; // +1 or -1
  waitTimer: number;
  resolved: boolean;
  honked: boolean;
}

export type IncidentSeverity = 'violation' | 'warning' | 'good';

export type ScoreAxis = 'safetyCheck' | 'signalsStops' | 'vulnerableUsers' | 'clearance' | 'smoothness';

export interface DrivingIncident {
  id: string;
  timestampSec: number;
  s: number;
  lat: number;
  lng: number;
  heading: number;
  speedKmh: number;
  severity: IncidentSeverity;
  axis: ScoreAxis;
  code: string;
  title: string;
  detail: string;
  advice: string;
  scoreDelta: number;
  replayClipId?: string;
}

export interface ReplayAgentSnapshot {
  id: string;
  kind: AgentKind;
  x: number;
  z: number;
  heading: number;
  width: number;
  length: number;
  color: string;
  hazardLights: boolean;
}

export interface ReplayFrame {
  t: number;
  x: number;
  z: number;
  heading: number;
  speedKmh: number;
  steer: number;
  blinker: VehicleState['blinker'];
  braking: boolean;
  agents: ReplayAgentSnapshot[];
}

export interface ReplayClip {
  id: string;
  incidentId: string;
  title: string;
  focusTimeSec: number;
  frames: ReplayFrame[];
}

export interface DriveSessionSummary {
  route: RouteData;
  config: SimulationConfig;
  durationSec: number;
  distanceMeters: number;
  totalScore: number;
  axisScores: Record<ScoreAxis, number>;
  incidents: DrivingIncident[];
  replayClips: Record<string, ReplayClip>;
  coachSummary: string;
  completed: boolean;
}

export interface SavedFavoriteRoute {
  id: string;
  name: string;
  start: GeoPoint;
  end: GeoPoint;
  startLabel: string;
  endLabel: string;
  savedAt: string;
}
