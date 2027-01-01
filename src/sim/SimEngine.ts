import * as THREE from 'three';
import {
  DEFAULT_SCENERY_SETTINGS,
  type CameraViewMode,
  type ControlInputState,
  type DriveSessionSummary,
  type DrivingIncident,
  type GearPosition,
  type RouteData,
  type RouteFeature,
  type SimulationConfig,
  type VehicleState,
  type WheelCalibration,
} from '../types/sim';
import { sampleRouteAtS } from '../services/geoProjection';
import { AIInstructor, type CoachMessage } from './AIInstructor';
import { createAgentVisual, type AgentVisual } from './AgentMeshFactory';
import { CarNavVoice, type CarNavGuidance } from './CarNavVoice';
import { SpeechService, loadTtsSettings } from './SpeechService';
import { SoundEffects } from './SoundEffects';
import { CockpitAndMirrors, type MirrorSlotRects } from './CockpitAndMirrors';
import { InputManager, type InputAction } from './InputManager';
import {
  DETAIL_ONLY_LAYER,
  PlateauTilesManager,
  type PlateauStatusSnapshot,
} from './PlateauTilesManager';
import { ReplayRecorder } from './ReplayRecorder';
import { RoadBuilder } from './RoadBuilder';
import { RuleEngine, type StopSignStatus } from './RuleEngine';
import { SceneryBuilder, type TerrainStatusSnapshot } from './SceneryBuilder';
import {
  runSceneIntegrityAudit,
  type SceneIntegrityReport,
} from './SceneIntegrityAuditor';
import {
  computeSpatialClearance,
  type SpatialClearanceTelemetry,
} from './SpatialClearance';
import { TrafficSimulation, getSignalColorAtTime } from './TrafficAI';
import { VehiclePhysics } from './VehiclePhysics';

const COCKPIT_ZOOM_KEY = 'real_drive_sim_cockpit_zoom';

function loadCockpitZoom(): number {
  try {
    const v = Number(localStorage.getItem(COCKPIT_ZOOM_KEY));
    return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0;
  } catch {
    return 0;
  }
}

export interface HudSnapshot {
  vehicle: VehicleState;
  input: ControlInputState;
  speedLimit: number;
  score: number;
  progressRatio: number;
  remainingMeters: number;
  elapsedSec: number;
  viewMode: CameraViewMode;
  transparentGuide: boolean;
  cockpitZoom: number;
  mirrorGlanceLeft: boolean;
  peekSignal: boolean;
  spatialClearance: SpatialClearanceTelemetry;
  nextFeature: { feature: RouteFeature; distanceMeters: number } | null;
  navGuidance: CarNavGuidance;
  stopStatus: StopSignStatus | null;
  preDriveReady: boolean;
  needsLights: boolean;
  needsWipers: boolean;
  paused: boolean;
  plateauStatus: PlateauStatusSnapshot;
  terrainStatus: TerrainStatusSnapshot;
  sceneAudit: SceneIntegrityReport | null;
}

export interface SimCallbacks {
  onHudUpdate: (hud: HudSnapshot) => void;
  onIncident: (incident: DrivingIncident) => void;
  onCoachMessage: (msg: CoachMessage) => void;
  onFinish: (summary: DriveSessionSummary) => void;
  getMirrorRects: () => MirrorSlotRects;
  /** Called every frame with the dashboard navi mount position (CSS px) for docking the navi screen */
  onNaviDock?: (anchor: { x: number; y: number; scale: number; visible: boolean; cockpit: boolean }) => void;
  /** Called every frame with steering wheel center position (CSS px) in cockpit view */
  onWheelAnchor?: (anchor: { x: number; y: number; scale: number; visible: boolean; cockpit: boolean }) => void;
  /** Called when the user presses ? to toggle the shortcut list overlay */
  onToggleHelp?: () => void;
}

export class SimEngine {
  private container: HTMLElement;
  private route: RouteData;
  private config: SimulationConfig;
  private callbacks: SimCallbacks;

  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private roadBuilder: RoadBuilder;
  private sceneryBuilder: SceneryBuilder;
  private plateauManager: PlateauTilesManager;
  private cockpit: CockpitAndMirrors;
  private inputManager: InputManager;
  private physics: VehiclePhysics;
  private traffic: TrafficSimulation;
  private recorder: ReplayRecorder;
  private rules: RuleEngine;
  private speechService: SpeechService;
  private instructor: AIInstructor;
  private carNav: CarNavVoice;
  private soundEffects = new SoundEffects();
  private latestNavGuidance: CarNavGuidance;
  private latestSceneAudit: SceneIntegrityReport | null = null;
  private auditTimer: number | null = null;

  private agentVisuals = new Map<string, AgentVisual>();
  private viewMode: CameraViewMode = 'cockpit';
  private transparentGuide = false;
  private cockpitZoom = loadCockpitZoom();
  private mirrorGlanceLeft = false;
  private peekSignal = false;
  private paused = false;
  private finished = false;
  private rafId = 0;
  private lastFrameTime = 0;
  private simTimeSec = 0;
  private hudEmitAccum = 0;
  private resizeObserver: ResizeObserver;

  constructor(
    container: HTMLElement,
    route: RouteData,
    config: SimulationConfig,
    wheelCalibration: WheelCalibration,
    callbacks: SimCallbacks,
  ) {
    this.container = container;
    this.route = route;
    this.config = config;
    this.callbacks = callbacks;

    // 1. Setup Three.js Renderer & Scene
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    this.renderer.setSize(container.clientWidth || 1280, container.clientHeight || 720);
    this.renderer.autoClear = false;
    container.innerHTML = '';
    container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(
      64,
      (container.clientWidth || 1280) / (container.clientHeight || 720),
      0.15,
      560,
    );
    // Main camera renders both layer 0 and detail layer 1 (PLATEAU frn/veg),
    // while rear-view mirror cameras in CockpitAndMirrors only render layer 0 to save 30-40% GPU cost!
    this.camera.layers.enable(DETAIL_ONLY_LAYER);

    // 2. Build 3D World (Scenery + PLATEAU 3D Tiles + Road)
    const isRain = config.weather === 'rain';
    const scenerySettings = config.scenery ?? DEFAULT_SCENERY_SETTINGS;
    this.sceneryBuilder = new SceneryBuilder(
      this.scene,
      route,
      config.segmentStartS,
      config.segmentEndS,
      config.timeOfDay,
      config.weather,
      scenerySettings,
      () => {
        this.plateauManager.onTerrainReady();
        this.scheduleSceneAudit();
      },
    );
    this.scene.add(this.sceneryBuilder.group);

    this.plateauManager = new PlateauTilesManager(route, scenerySettings, config.timeOfDay, {
      onBuildingsVisibleChange: (hasPlateauBuildings) => {
        this.sceneryBuilder.setOsmBuildingsVisible(!hasPlateauBuildings);
        this.scheduleSceneAudit();
      },
      sampleTerrainHeight: (x, z) => this.sceneryBuilder.sampleTerrainHeightAt(x, z),
      isTerrainReady: () => this.sceneryBuilder.isTerrainReady(),
      onTilesChanged: () => this.scheduleSceneAudit(),
    });
    this.scene.add(this.plateauManager.group);
    this.plateauManager.start(this.camera, this.renderer);

    this.roadBuilder = new RoadBuilder(route, config.segmentStartS, config.segmentEndS, isRain);
    this.scene.add(this.roadBuilder.group);

    // 3. Build Physics, Cockpit, AI Traffic, Recorder, Rules, Coach, CarNav
    this.physics = new VehiclePhysics(
      config.vehicleClass,
      config.weather,
      route.samples,
      config.segmentStartS,
      config.requirePreDriveRoutine,
    );
    this.cockpit = new CockpitAndMirrors(this.physics.spec);
    this.scene.add(this.cockpit.vehicleGroup);

    this.traffic = new TrafficSimulation(route, config);
    this.recorder = new ReplayRecorder();
    this.speechService = new SpeechService(config.ttsSettings ?? loadTtsSettings());
    this.instructor = new AIInstructor(
      config.coachingMode,
      config.voiceCoachEnabled,
      config.voiceRate,
      callbacks.onCoachMessage,
      this.speechService,
    );
    this.carNav = new CarNavVoice(
      route,
      config.segmentStartS,
      config.segmentEndS,
      config.naviVoiceEnabled ?? true,
      undefined,
      this.speechService,
    );
    this.latestNavGuidance = this.carNav.computeGuidance(this.physics.state.s);

    this.rules = new RuleEngine(route, config, this.physics.spec, this.recorder, (inc) => {
      callbacks.onIncident(inc);
      this.instructor.announceIncident(inc);
    });

    this.inputManager = new InputManager(wheelCalibration, (action) => this.handleAction(action));
    this.inputManager.attach(container);

    this.resizeObserver = new ResizeObserver(() => {
      const w = Math.max(320, this.container.clientWidth);
      const h = Math.max(240, this.container.clientHeight);
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(w, h);
      this.plateauManager.onResize();
    });
    this.resizeObserver.observe(container);

    // Opening announcements (Car Navi start + AI Instructor welcome)
    this.carNav.announceStart();
    this.latestNavGuidance = this.carNav.computeGuidance(this.physics.state.s);

    if (config.requirePreDriveRoutine) {
      this.instructor.speak(
        '教習を始めます。まずシートベルト、エンジン始動、シフトをD、サイドブレーキ解除の順で発進準備をしましょう。',
        'info',
        false,
      );
    } else {
      this.instructor.speak(
        '走行を開始します。カーナビの地図と音声を確認しながら安全ペースで走りましょう。',
        'info',
        false,
      );
    }

    this.scheduleSceneAudit();
    this.lastFrameTime = performance.now();
    this.loop(this.lastFrameTime);
  }

  public setWheelCalibration(cal: WheelCalibration): void {
    this.inputManager.setCalibration(cal);
  }

  public setVoiceEnabled(enabled: boolean): void {
    this.instructor.setVoiceEnabled(enabled);
  }

  public setNaviVoiceEnabled(enabled: boolean): void {
    this.carNav.setEnabled(enabled);
  }

  public repeatNaviGuidance(): void {
    this.carNav.repeatCurrentGuidance(this.physics.state.s);
    this.latestNavGuidance = this.carNav.computeGuidance(this.physics.state.s);
  }

  public setTrackpadSteer(value: number, dragging = false): void {
    this.inputManager.setTrackpadSteer(value, dragging);
  }

  public nudgeTrackpadSteer(delta: number): void {
    this.inputManager.nudgeTrackpadSteer(delta);
  }

  public centerTrackpadSteer(): void {
    this.inputManager.centerTrackpadSteer();
  }

  public setPaused(paused: boolean): void {
    this.paused = paused;
  }

  public setViewMode(mode: CameraViewMode): void {
    this.viewMode = mode;
  }

  public setGear(gear: GearPosition): void {
    this.physics.setGear(gear, 1);
  }

  public toggleSpatialGuide(): void {
    this.transparentGuide = !this.transparentGuide;
    this.cockpit.setTransparentGuide(this.transparentGuide);
  }

  /** Cockpit viewpoint zoom: 0 = driver's eye, 1 = pulled back (left door mirror in view) */
  public setCockpitZoom(value: number): void {
    this.cockpitZoom = Math.max(0, Math.min(1, Math.round(value * 10) / 10));
    try {
      localStorage.setItem(COCKPIT_ZOOM_KEY, String(this.cockpitZoom));
    } catch {
      // ignore storage errors
    }
  }

  public toggleMirrorGlanceLeft(): void {
    this.mirrorGlanceLeft = !this.mirrorGlanceLeft;
    if (this.mirrorGlanceLeft) {
      this.peekSignal = false;
      if (this.viewMode !== 'cockpit') this.viewMode = 'cockpit';
    }
  }

  public togglePeekSignal(): void {
    this.peekSignal = !this.peekSignal;
    if (this.peekSignal) {
      this.mirrorGlanceLeft = false;
      if (this.viewMode !== 'cockpit') this.viewMode = 'cockpit';
    }
  }

  public handleAction(action: InputAction): void {
    const order: GearPosition[] = ['P', 'R', 'N', 'D'];
    if (action === 'leftBlinker') this.physics.toggleBlinker('left');
    else if (action === 'rightBlinker') this.physics.toggleBlinker('right');
    else if (action === 'cancelBlinker') this.physics.state.blinker = 'none';
    else if (action === 'hazard') this.physics.toggleBlinker('hazard');
    else if (action === 'shiftToggle') this.physics.cycleGear();
    else if (action === 'zoomIn') this.setCockpitZoom(this.cockpitZoom - 0.2);
    else if (action === 'zoomOut') this.setCockpitZoom(this.cockpitZoom + 0.2);
    else if (action === 'mirrorGlanceLeft') this.toggleMirrorGlanceLeft();
    else if (action === 'peekSignal') this.togglePeekSignal();
    else if (action === 'shiftP') this.physics.setGear('P', 1);
    else if (action === 'shiftR') this.physics.setGear('R', 1);
    else if (action === 'shiftN') this.physics.setGear('N', 1);
    else if (action === 'shiftD') this.physics.setGear('D', 1);
    else if (action === 'shiftUp') {
      const idx = order.indexOf(this.physics.state.gear);
      if (idx < order.length - 1) this.physics.setGear(order[idx + 1], 1);
    } else if (action === 'shiftDown') {
      const idx = order.indexOf(this.physics.state.gear);
      if (idx > 0) this.physics.setGear(order[idx - 1], 1);
    } else if (action === 'cameraToggle') {
      const camOrder: CameraViewMode[] = ['cockpit', 'hood', 'chase'];
      this.viewMode = camOrder[(camOrder.indexOf(this.viewMode) + 1) % camOrder.length];
    } else if (action === 'toggleSpatialGuide') {
      this.toggleSpatialGuide();
    } else if (action === 'parkingBrake') {
      this.physics.state.parkingBrakeOn = !this.physics.state.parkingBrakeOn;
    } else if (action === 'headlights') {
      this.physics.state.headlightsOn = !this.physics.state.headlightsOn;
    } else if (action === 'wipers') {
      this.physics.state.wipersOn = !this.physics.state.wipersOn;
    } else if (action === 'seatbelt') {
      this.physics.state.seatbeltOn = !this.physics.state.seatbeltOn;
    } else if (action === 'engine') {
      this.physics.state.engineOn = !this.physics.state.engineOn;
    } else if (action === 'toggleHelp') {
      this.callbacks.onToggleHelp?.();
    }
  }

  public finishSession(completed = false): void {
    if (this.finished) return;
    this.finished = true;
    this.instructor.stop();
    const replayClips = this.recorder.flushAll();
    const summary: DriveSessionSummary = {
      route: this.route,
      config: this.config,
      durationSec: this.simTimeSec,
      distanceMeters: Math.max(0, this.physics.state.s - this.config.segmentStartS),
      totalScore: Math.round(this.rules.score),
      axisScores: {
        safetyCheck: Math.round(this.rules.axisScores.safetyCheck),
        signalsStops: Math.round(this.rules.axisScores.signalsStops),
        vulnerableUsers: Math.round(this.rules.axisScores.vulnerableUsers),
        clearance: Math.round(this.rules.axisScores.clearance),
        smoothness: Math.round(this.rules.axisScores.smoothness),
      },
      incidents: [...this.rules.incidents],
      replayClips,
      coachSummary: this.rules.buildCoachSummary(),
      completed,
    };
    this.callbacks.onFinish(summary);
  }

  private loop = (now: number): void => {
    if (this.finished) return;
    this.rafId = requestAnimationFrame(this.loop);

    const rawDt = (now - this.lastFrameTime) / 1000;
    this.lastFrameTime = now;
    const dt = Math.min(0.05, Math.max(0.001, rawDt));

    const input = this.inputManager.poll(dt, this.physics.state.speed);

    if (!this.paused) {
      this.simTimeSec += dt;

      // 1. Physics & corridor check (intersection & real surrounding-road aware)
      this.physics.step(dt, input, this.route.samples);
      const hitBoundary = this.physics.constrainToCorridor(
        this.route.samples,
        this.route.surroundingRoads,
        this.route.features,
      );

      // 2. Traffic & Signals
      this.traffic.step(dt, this.simTimeSec, this.physics.state);
      this.roadBuilder.updateSignalLights((idx) => getSignalColorAtTime(idx, this.simTimeSec));

      // 3. Rule Engine, Instructor & Car Navi Voice
      // Glancing at the left door mirror counts as a left-side safety check (巻き込み確認)
      const ruleInput = this.mirrorGlanceLeft ? { ...input, lookOffset: -1 } : input;
      this.rules.step(dt, this.simTimeSec, this.physics.state, ruleInput, this.traffic.agents, hitBoundary);
      this.instructor.updateProactiveCoaching(this.route, this.physics.state, this.traffic.agents);
      this.latestNavGuidance = this.carNav.step(this.physics.state.s);

      // 4. Dashcam replay recording
      this.recorder.recordFrame(this.simTimeSec, this.physics.state, this.traffic.agents, input.brake > 0.15);

      // 5. Weather update
      this.sceneryBuilder.updateRain(dt, this.physics.state.x, this.physics.state.z, this.physics.state.y ?? 0);

      // 6. Sync 3D agent meshes
      this.syncAgentMeshes();

      // 7. Auto-complete when reaching end of selected segment
      if (this.physics.state.s >= this.config.segmentEndS - 8) {
        this.finishSession(true);
        return;
      }
    }

    // In-cabin audio feedback: blinker relay tick-tock & dual-tone car horn
    const blinkerActive = !this.paused && this.physics.state.blinker !== 'none';
    const blinkOn = Math.floor(this.simTimeSec * 2.4) % 2 === 0;
    this.soundEffects.updateBlinker(blinkerActive, blinkOn);
    this.soundEffects.updateHorn(!this.paused && input.horn);

    // Sync Cockpit + Main Camera
    this.cockpit.sync(
      dt,
      this.physics.state,
      this.viewMode,
      this.camera,
      input.lookOffset,
      this.config.autoCameraLookOnSteer,
      { zoom: this.cockpitZoom, glanceLeft: this.mirrorGlanceLeft, peekSignal: this.peekSignal },
    );

    // Stream & refine PLATEAU 3D Tiles around current camera/vehicle viewpoint
    this.plateauManager.update({ x: this.physics.state.x, z: this.physics.state.z });

    // Render Main Viewport + 3 Live Rear-View Mirrors
    if (this.callbacks.onNaviDock || this.callbacks.onWheelAnchor) {
      const el = this.renderer.domElement;
      const isCockpit = this.viewMode === 'cockpit';
      if (this.callbacks.onNaviDock) {
        const a = this.cockpit.getNaviDockAnchor(this.camera, this.viewMode, el.clientWidth, el.clientHeight);
        this.callbacks.onNaviDock({ ...a, cockpit: isCockpit });
      }
      if (this.callbacks.onWheelAnchor) {
        const w = this.cockpit.getSteeringWheelAnchor(this.camera, this.viewMode, el.clientWidth, el.clientHeight);
        this.callbacks.onWheelAnchor({ ...w, cockpit: isCockpit });
      }
    }

    const mirrorRects = this.callbacks.getMirrorRects();
    this.cockpit.updateMirrorTextures(this.renderer, this.scene, mirrorRects, this.viewMode);
    this.renderer.setRenderTarget(null);
    this.renderer.clear();
    this.renderer.render(this.scene, this.camera);
    this.cockpit.blitMirrorSlots(this.renderer, mirrorRects);

    // Emit HUD state at ~15Hz for smooth React UI without overhead
    this.hudEmitAccum += dt;
    if (this.hudEmitAccum >= 0.065) {
      this.hudEmitAccum = 0;
      const sample = sampleRouteAtS(this.route.samples, this.physics.state.s);
      const span = Math.max(1, this.config.segmentEndS - this.config.segmentStartS);
      const progressRatio = Math.max(
        0,
        Math.min(1, (this.physics.state.s - this.config.segmentStartS) / span),
      );
      const nextF = this.route.features.find(
        (f) => f.s > this.physics.state.s + 2 && f.s <= this.config.segmentEndS,
      );
      const spatialClearance = computeSpatialClearance(
        this.physics.state,
        this.physics.spec,
        sample,
        this.traffic.agents,
      );

      this.callbacks.onHudUpdate({
        vehicle: { ...this.physics.state },
        input,
        speedLimit: sample.speedLimit,
        score: Math.round(this.rules.score),
        progressRatio,
        remainingMeters: Math.max(0, Math.round(this.config.segmentEndS - this.physics.state.s)),
        elapsedSec: this.simTimeSec,
        viewMode: this.viewMode,
        transparentGuide: this.transparentGuide,
        cockpitZoom: this.cockpitZoom,
        mirrorGlanceLeft: this.mirrorGlanceLeft,
        peekSignal: this.peekSignal,
        spatialClearance,
        nextFeature: nextF
          ? { feature: nextF, distanceMeters: Math.round(nextF.s - this.physics.state.s) }
          : null,
        navGuidance: { ...this.latestNavGuidance },
        stopStatus: this.rules.activeStopStatus ? { ...this.rules.activeStopStatus } : null,
        preDriveReady: this.physics.isPreDriveReady(),
        needsLights:
          this.config.timeOfDay === 'dusk' ||
          this.config.timeOfDay === 'night' ||
          this.config.weather === 'rain',
        needsWipers: this.config.weather === 'rain',
        paused: this.paused,
        plateauStatus: this.plateauManager.getStatus(),
        terrainStatus: this.sceneryBuilder.getTerrainStatus(),
        sceneAudit: this.latestSceneAudit,
      });
    }
  };

  public adjustPlateauHeightOffset(deltaMeters: number): number {
    return this.plateauManager.adjustManualHeightOffset(deltaMeters);
  }

  public retryPlateau(): void {
    this.plateauManager.retry();
  }

  private scheduleSceneAudit(): void {
    if (this.finished) return;
    if (this.auditTimer !== null) {
      window.clearTimeout(this.auditTimer);
    }
    this.auditTimer = window.setTimeout(() => {
      this.auditTimer = null;
      if (!this.finished) {
        this.runSceneAuditNow();
      }
    }, 550);
  }

  public runSceneAuditNow(): SceneIntegrityReport {
    const report = runSceneIntegrityAudit({
      samples: this.route.samples,
      surroundingRoads: this.route.surroundingRoads,
      sampleTerrainHeight: (x, z) => this.sceneryBuilder.sampleTerrainHeightAt(x, z),
      buildingRoots: [
        this.sceneryBuilder.getOsmBuildingsGroup(),
        this.sceneryBuilder.getOsmStructuresGroup(),
        ...this.plateauManager.getBuildingGroups(),
      ],
      sanitizedPlateauBuildings: this.plateauManager.getStatus().sanitizedBuildingCount,
      focusXZ: { x: this.physics.state.x, z: this.physics.state.z },
    });
    this.latestSceneAudit = report;
    if (typeof window !== 'undefined') {
      const w = window as unknown as Record<string, unknown>;
      w.__REAL_DRIVE_SIM_AUDIT__ = report;
      w.__REAL_DRIVE_SIM_RUN_AUDIT__ = () => this.runSceneAuditNow();
    }
    return report;
  }

  private syncAgentMeshes(): void {
    const activeIds = new Set<string>();
    const blinkOn = Math.floor(this.simTimeSec * 2.4) % 2 === 0;
    const isRain = this.config.weather === 'rain';

    for (const agent of this.traffic.agents) {
      activeIds.add(agent.id);
      let vis = this.agentVisuals.get(agent.id);
      if (!vis) {
        vis = createAgentVisual(agent, isRain);
        this.agentVisuals.set(agent.id, vis);
        this.scene.add(vis.group);
      }
      const smp = sampleRouteAtS(this.route.samples, agent.s);
      const ay = smp.y ?? 0;
      const slopeRad = Math.atan(smp.grade ?? 0);
      const isVehicle =
        agent.kind === 'parked_car' ||
        agent.kind === 'parked_truck' ||
        agent.kind === 'oncoming_car' ||
        agent.kind === 'lead_car' ||
        agent.kind === 'rear_car' ||
        agent.kind === 'cyclist';

      vis.group.position.set(agent.x, ay, agent.z);
      vis.group.rotation.order = 'YXZ';
      const pitchX = !isVehicle ? 0 : agent.kind === 'oncoming_car' ? -slopeRad : slopeRad;
      vis.group.rotation.set(pitchX, -agent.heading, 0);

      if (vis.hazardMat) {
        vis.hazardMat.emissiveIntensity = agent.hazardLights && blinkOn ? 2.2 : 0.05;
      }
      if (vis.brakeMat) {
        vis.brakeMat.emissiveIntensity = agent.brakeLights ? 2.2 : 0.25;
      }
    }

    for (const [id, vis] of this.agentVisuals.entries()) {
      if (!activeIds.has(id)) {
        this.scene.remove(vis.group);
        this.agentVisuals.delete(id);
      }
    }
  }

  public dispose(): void {
    this.finished = true;
    if (this.auditTimer !== null) {
      window.clearTimeout(this.auditTimer);
      this.auditTimer = null;
    }
    cancelAnimationFrame(this.rafId);
    this.resizeObserver.disconnect();
    this.inputManager.detach();
    this.instructor.stop();
    this.speechService.dispose();
    this.soundEffects.dispose();
    this.plateauManager.dispose();
    this.sceneryBuilder.dispose();
    this.cockpit.dispose();
    this.renderer.dispose();
    this.container.innerHTML = '';
  }
}
