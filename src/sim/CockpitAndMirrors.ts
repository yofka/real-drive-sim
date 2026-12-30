import * as THREE from 'three';
import type { CameraViewMode, VehicleSpec, VehicleState } from '../types/sim';

export interface MirrorSlotRects {
  left: DOMRect | null;
  center: DOMRect | null;
  right: DOMRect | null;
}

export class CockpitAndMirrors {
  public vehicleGroup = new THREE.Group();
  private cockpitGroup = new THREE.Group();
  private exteriorGroup = new THREE.Group();
  private spatialGuideGroup = new THREE.Group();
  private steeringWheel = new THREE.Group();
  private wiperLeft = new THREE.Group();
  private wiperRight = new THREE.Group();
  private headlightLeft: THREE.SpotLight;
  private headlightRight: THREE.SpotLight;
  private spec: VehicleSpec;

  // Materials switched between opaque and semi-transparent in X-Ray vehicle-width mode
  private dashMat!: THREE.MeshStandardMaterial;
  private hoodMat!: THREE.MeshStandardMaterial;
  private pillarMat!: THREE.MeshStandardMaterial;
  private exteriorBodyMat!: THREE.MeshStandardMaterial;
  private exteriorCabinMat!: THREE.MeshStandardMaterial;

  // Steerable front wheel pivots + dynamic predicted path lines
  private frontLeftWheelPivot = new THREE.Group();
  private frontRightWheelPivot = new THREE.Group();
  private leftPathLine!: THREE.Line;
  private rightPathLine!: THREE.Line;
  private transparentGuide = false;

  // Live mirror cameras + render targets + screen-space horizontal-flip quad
  private leftMirrorCam: THREE.PerspectiveCamera;
  private centerMirrorCam: THREE.PerspectiveCamera;
  private rightMirrorCam: THREE.PerspectiveCamera;
  private mirrorTarget: THREE.WebGLRenderTarget;
  private quadScene: THREE.Scene;
  private quadCam: THREE.OrthographicCamera;
  private quadMat: THREE.MeshBasicMaterial;
  private wiperPhase = 0;

  constructor(spec: VehicleSpec) {
    this.spec = spec;
    this.buildCockpit(spec);
    this.buildExterior(spec);
    this.buildSpatialGuide(spec);
    this.spatialGuideGroup.visible = false;
    this.vehicleGroup.add(this.cockpitGroup, this.exteriorGroup, this.spatialGuideGroup);

    // Working headlights
    this.headlightLeft = this.createHeadlight(-spec.width * 0.35, -spec.length * 0.45);
    this.headlightRight = this.createHeadlight(spec.width * 0.35, -spec.length * 0.45);
    this.vehicleGroup.add(this.headlightLeft, this.headlightLeft.target);
    this.vehicleGroup.add(this.headlightRight, this.headlightRight.target);

    // Rear-facing cameras for live mirrors (mounted on vehicleGroup so they follow car heading)
    this.leftMirrorCam = new THREE.PerspectiveCamera(46, 200 / 112, 0.3, 130);
    this.leftMirrorCam.position.set(-spec.width / 2 - 0.08, spec.eyeHeight - 0.14, -0.35);
    this.leftMirrorCam.rotation.y = Math.PI + 0.14; // slightly angled outward left

    this.centerMirrorCam = new THREE.PerspectiveCamera(42, 280 / 82, 0.3, 160);
    this.centerMirrorCam.position.set(0, spec.eyeHeight + 0.08, 0.4);
    this.centerMirrorCam.rotation.y = Math.PI;

    this.rightMirrorCam = new THREE.PerspectiveCamera(46, 200 / 112, 0.3, 130);
    this.rightMirrorCam.position.set(spec.width / 2 + 0.08, spec.eyeHeight - 0.14, -0.35);
    this.rightMirrorCam.rotation.y = Math.PI - 0.14; // slightly angled outward right

    this.vehicleGroup.add(this.leftMirrorCam, this.centerMirrorCam, this.rightMirrorCam);

    // Shared render target + flipped quad to blit real horizontally-mirrored image without culling bugs
    this.mirrorTarget = new THREE.WebGLRenderTarget(320, 180, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
    });
    this.quadScene = new THREE.Scene();
    this.quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const quadGeo = new THREE.PlaneGeometry(2, 2);
    // Flip U coordinate (1 -> 0) for authentic mirror reflection!
    const uvAttr = quadGeo.attributes.uv;
    for (let i = 0; i < uvAttr.count; i++) {
      uvAttr.setX(i, 1 - uvAttr.getX(i));
    }
    this.quadMat = new THREE.MeshBasicMaterial({ map: this.mirrorTarget.texture });
    this.quadScene.add(new THREE.Mesh(quadGeo, this.quadMat));
  }

  public setTransparentGuide(enabled: boolean): void {
    this.transparentGuide = enabled;
    this.spatialGuideGroup.visible = enabled;

    const applyGhost = (mat: THREE.MeshStandardMaterial, ghostOpacity: number) => {
      mat.transparent = enabled;
      mat.opacity = enabled ? ghostOpacity : 1.0;
      mat.depthWrite = !enabled;
      mat.needsUpdate = true;
    };

    applyGhost(this.hoodMat, 0.18);
    applyGhost(this.dashMat, 0.24);
    applyGhost(this.pillarMat, 0.32);
    applyGhost(this.exteriorBodyMat, 0.25);
    applyGhost(this.exteriorCabinMat, 0.22);
  }

  private createHeadlight(x: number, z: number): THREE.SpotLight {
    const light = new THREE.SpotLight(0xfff6dc, 0, 75, Math.PI / 4.2, 0.45, 1.3);
    light.position.set(x, 0.72, z);
    light.target.position.set(x * 0.5, 0.1, z - 28);
    return light;
  }

  private buildCockpit(spec: VehicleSpec): void {
    this.dashMat = new THREE.MeshStandardMaterial({ color: 0x1e242d, roughness: 0.8 });
    this.hoodMat = new THREE.MeshStandardMaterial({
      color: 0xe8edf3,
      roughness: 0.35,
      metalness: 0.2,
    });
    this.pillarMat = new THREE.MeshStandardMaterial({ color: 0x262e39, roughness: 0.85 });

    // Vehicle-width-accurate hood (crucial for Japanese left-curb & narrow-road width sense!)
    const hood = new THREE.Mesh(
      new THREE.BoxGeometry(spec.width * 0.96, 0.14, spec.hoodLength),
      this.hoodMat,
    );
    hood.position.set(0, spec.eyeHeight - 0.36, -0.75 - spec.hoodLength / 2);
    this.cockpitGroup.add(hood);

    // Subtle left front corner width-marker (like Japanese beginner pole / corner ridge)
    const cornerMarker = new THREE.Mesh(
      new THREE.CylinderGeometry(0.015, 0.015, 0.24, 8),
      new THREE.MeshStandardMaterial({ color: 0x38bdf8, emissive: 0x0284c7, emissiveIntensity: 0.6 }),
    );
    cornerMarker.position.set(-spec.width * 0.47, spec.eyeHeight - 0.2, -0.72 - spec.hoodLength);
    this.cockpitGroup.add(cornerMarker);

    // Dashboard across cabin
    const dash = new THREE.Mesh(
      new THREE.BoxGeometry(spec.width * 0.94, 0.28, 0.52),
      this.dashMat,
    );
    dash.position.set(0, spec.eyeHeight - 0.34, -0.58);
    this.cockpitGroup.add(dash);

    // Left and right A-pillars
    const pillarGeo = new THREE.BoxGeometry(0.075, 0.85, 0.09);
    const leftPillar = new THREE.Mesh(pillarGeo, this.pillarMat);
    leftPillar.position.set(-spec.width * 0.45, spec.eyeHeight + 0.05, -0.55);
    leftPillar.rotation.x = 0.48;
    leftPillar.rotation.z = -0.14;
    const rightPillar = new THREE.Mesh(pillarGeo, this.pillarMat);
    rightPillar.position.set(spec.width * 0.45, spec.eyeHeight + 0.05, -0.55);
    rightPillar.rotation.x = 0.48;
    rightPillar.rotation.z = 0.14;
    this.cockpitGroup.add(leftPillar, rightPillar);

    // Right-hand-drive steering wheel (+X side in Japan!)
    const driverX = Math.min(0.4, spec.width * 0.23);
    this.steeringWheel.position.set(driverX, spec.eyeHeight - 0.28, -0.34);
    this.steeringWheel.rotation.x = -0.26;
    const rim = new THREE.Mesh(
      new THREE.TorusGeometry(0.175, 0.019, 10, 28),
      new THREE.MeshStandardMaterial({ color: 0x11161d, roughness: 0.65 }),
    );
    const hub = new THREE.Mesh(
      new THREE.CylinderGeometry(0.055, 0.055, 0.03, 16),
      new THREE.MeshStandardMaterial({ color: 0x1f2937 }),
    );
    hub.rotation.x = Math.PI / 2;
    const spoke = new THREE.Mesh(
      new THREE.BoxGeometry(0.32, 0.025, 0.02),
      new THREE.MeshStandardMaterial({ color: 0x334155 }),
    );
    const topMark = new THREE.Mesh(
      new THREE.BoxGeometry(0.025, 0.03, 0.042),
      new THREE.MeshStandardMaterial({ color: 0x38bdf8, emissive: 0x0284c7, emissiveIntensity: 0.6 }),
    );
    topMark.position.y = 0.175;
    this.steeringWheel.add(rim, hub, spoke, topMark);
    this.cockpitGroup.add(this.steeringWheel);

    // Windshield wipers
    const bladeMat = new THREE.MeshStandardMaterial({ color: 0x0f172a });
    const bladeGeo = new THREE.BoxGeometry(0.56, 0.018, 0.02);
    const b1 = new THREE.Mesh(bladeGeo, bladeMat);
    b1.position.set(0.28, 0, 0);
    this.wiperLeft.add(b1);
    this.wiperLeft.position.set(-0.46, spec.eyeHeight - 0.22, -0.78);

    const b2 = new THREE.Mesh(bladeGeo, bladeMat);
    b2.position.set(0.28, 0, 0);
    this.wiperRight.add(b2);
    this.wiperRight.position.set(0.06, spec.eyeHeight - 0.22, -0.78);
    this.cockpitGroup.add(this.wiperLeft, this.wiperRight);
  }

  private buildExterior(spec: VehicleSpec): void {
    this.exteriorBodyMat = new THREE.MeshStandardMaterial({
      color: 0xe2e8f0,
      roughness: 0.32,
      metalness: 0.22,
    });
    this.exteriorCabinMat = new THREE.MeshStandardMaterial({
      color: 0x1e293b,
      roughness: 0.2,
      metalness: 0.35,
    });
    const lower = new THREE.Mesh(
      new THREE.BoxGeometry(spec.width, 0.74, spec.length),
      this.exteriorBodyMat,
    );
    lower.position.y = 0.62;
    const cabin = new THREE.Mesh(
      new THREE.BoxGeometry(spec.width * 0.88, 0.62, spec.length * 0.56),
      this.exteriorCabinMat,
    );
    cabin.position.set(0, 1.24, 0.15);
    this.exteriorGroup.add(lower, cabin);
  }

  /**
   * Build ClearSight / X-Ray Vehicle Spatial Awareness Overlay:
   * - 4 visible 3D tires (front two swivel live with steering angle!)
   * - Luminous front bumper bar + left/right corner beacons
   * - Body-width rails + Door-mirror (+18cm) outer clearance rails
   * - Dynamic Ackermann predicted path curves on the road ahead
   */
  private buildSpatialGuide(spec: VehicleSpec): void {
    const hw = spec.width / 2;
    const hl = spec.length / 2;
    const frontAxleZ = -spec.wheelbase / 2;
    const rearAxleZ = spec.wheelbase / 2;
    const wheelX = hw - 0.14;

    const makeTire = (accentHex: number) => {
      const g = new THREE.Group();
      const tireGeo = new THREE.CylinderGeometry(0.31, 0.31, 0.22, 18);
      tireGeo.rotateZ(Math.PI / 2);
      const tire = new THREE.Mesh(
        tireGeo,
        new THREE.MeshStandardMaterial({
          color: 0x1e293b,
          emissive: accentHex,
          emissiveIntensity: 0.35,
          roughness: 0.6,
        }),
      );
      tire.position.y = 0.31;
      g.add(tire);

      // Luminous tread band + ground contact patch so driver sees exact tire-to-white-line alignment
      const patch = new THREE.Mesh(
        new THREE.PlaneGeometry(0.24, 0.66),
        new THREE.MeshBasicMaterial({
          color: accentHex,
          transparent: true,
          opacity: 0.85,
          depthTest: true,
        }),
      );
      patch.rotation.x = -Math.PI / 2;
      patch.position.y = 0.06;
      g.add(patch);
      return g;
    };

    // Front steerable wheels (Left = bright cyan, Right = bright amber)
    this.frontLeftWheelPivot.position.set(-wheelX, 0, frontAxleZ);
    this.frontLeftWheelPivot.add(makeTire(0x38bdf8));
    this.frontRightWheelPivot.position.set(wheelX, 0, frontAxleZ);
    this.frontRightWheelPivot.add(makeTire(0xf59e0b));

    const rearLeft = makeTire(0x38bdf8);
    rearLeft.position.set(-wheelX, 0, rearAxleZ);
    const rearRight = makeTire(0xf59e0b);
    rearRight.position.set(wheelX, 0, rearAxleZ);

    this.spatialGuideGroup.add(
      this.frontLeftWheelPivot,
      this.frontRightWheelPivot,
      rearLeft,
      rearRight,
    );

    // Front bumper visible 3D bar + ground projection line
    const bumperCyanMat = new THREE.MeshBasicMaterial({ color: 0x22d3ee });
    const frontBumperBar = new THREE.Mesh(new THREE.BoxGeometry(spec.width, 0.07, 0.08), bumperCyanMat);
    frontBumperBar.position.set(0, 0.34, -hl);
    this.spatialGuideGroup.add(frontBumperBar);

    const frontGroundBar = new THREE.Mesh(new THREE.PlaneGeometry(spec.width, 0.08), bumperCyanMat);
    frontGroundBar.rotation.x = -Math.PI / 2;
    frontGroundBar.position.set(0, 0.062, -hl);
    this.spatialGuideGroup.add(frontGroundBar);

    // Vertical corner beacons at front bumper edges (left & right width limits)
    const cornerPostGeo = new THREE.CylinderGeometry(0.02, 0.02, 0.52, 8);
    const flPost = new THREE.Mesh(cornerPostGeo, bumperCyanMat);
    flPost.position.set(-hw, 0.32, -hl);
    const frPost = new THREE.Mesh(cornerPostGeo, bumperCyanMat);
    frPost.position.set(hw, 0.32, -hl);
    this.spatialGuideGroup.add(flPost, frPost);

    // Stop-line distance reference bars (1.0m ahead of front bumper)
    const stopRefBar = new THREE.Mesh(
      new THREE.PlaneGeometry(spec.width, 0.04),
      new THREE.MeshBasicMaterial({ color: 0x4ade80, transparent: true, opacity: 0.7 }),
    );
    stopRefBar.rotation.x = -Math.PI / 2;
    stopRefBar.position.set(0, 0.058, -hl - 1.0);
    this.spatialGuideGroup.add(stopRefBar);

    // Door Mirror Outer Clearance Markers (+18cm beyond body width on both sides!)
    const mirrorAmberMat = new THREE.MeshBasicMaterial({
      color: 0xf59e0b,
      transparent: true,
      opacity: 0.88,
    });
    const mirrorOuterX = hw + 0.18;
    for (const side of [-1, 1] as const) {
      // Side mirror housing highlight
      const mirrorBox = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.12, 0.14), mirrorAmberMat);
      mirrorBox.position.set(side * (hw + 0.09), spec.eyeHeight - 0.18, -0.45);
      this.spatialGuideGroup.add(mirrorBox);

      // Ground projection rail showing full mirror outer clearance along the car + 2m ahead
      const rail = new THREE.Mesh(
        new THREE.PlaneGeometry(0.05, spec.length + 2.2),
        mirrorAmberMat,
      );
      rail.rotation.x = -Math.PI / 2;
      rail.position.set(side * mirrorOuterX, 0.056, -1.1);
      this.spatialGuideGroup.add(rail);

      // Body-width side rail (cyan)
      const bodyRail = new THREE.Mesh(
        new THREE.PlaneGeometry(0.045, spec.length),
        new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.65 }),
      );
      bodyRail.rotation.x = -Math.PI / 2;
      bodyRail.position.set(side * hw, 0.057, 0);
      this.spatialGuideGroup.add(bodyRail);
    }

    // Dynamic steering-coupled predicted path curves (updated every frame in sync())
    const initPts = Array.from({ length: 16 }, () => new THREE.Vector3());
    this.leftPathLine = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(initPts),
      new THREE.LineBasicMaterial({ color: 0x38bdf8 }),
    );
    this.rightPathLine = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(initPts),
      new THREE.LineBasicMaterial({ color: 0xf59e0b }),
    );
    this.spatialGuideGroup.add(this.leftPathLine, this.rightPathLine);
  }

  private updatePredictedPaths(steerAngle: number): void {
    const hw = this.spec.width / 2;
    const startZ = -this.spec.length / 2;
    const kappa = Math.tan(steerAngle) / this.spec.wheelbase; // curvature (+ turns right)
    const steps = 16;
    const maxArc = 7.0;

    const updateCurve = (line: THREE.Line, sideX: number) => {
      const pos = line.geometry.attributes.position as THREE.BufferAttribute;
      for (let i = 0; i < steps; i++) {
        const s = (i / (steps - 1)) * maxArc;
        let lx: number;
        let lz: number;
        if (Math.abs(kappa) < 0.002) {
          lx = sideX;
          lz = startZ - s;
        } else {
          const R = 1 / kappa;
          const theta = s * kappa;
          // Center of turn lies at (R, 0) in vehicle local XZ where -Z is forward
          const rSide = R - sideX;
          lx = R - rSide * Math.cos(theta);
          lz = startZ - rSide * Math.sin(theta);
        }
        pos.setXYZ(i, lx, 0.065, lz);
      }
      pos.needsUpdate = true;
    };

    updateCurve(this.leftPathLine, -hw);
    updateCurve(this.rightPathLine, hw);
  }

  public sync(
    dt: number,
    state: VehicleState,
    viewMode: CameraViewMode,
    camera: THREE.PerspectiveCamera,
    lookOffset: number,
    autoCameraLookOnSteer: boolean,
  ): void {
    const vehY = state.y ?? 0;
    const roadPitch = state.roadPitch ?? 0;
    this.vehicleGroup.position.set(state.x, vehY, state.z);
    this.vehicleGroup.rotation.order = 'YXZ';
    this.vehicleGroup.rotation.set(roadPitch + state.pitch, -state.heading, 0);

    // Steering wheel & wipers
    this.steeringWheel.rotation.z = -state.wheelSteerVisual;
    if (this.transparentGuide) {
      // Swivel visible 3D front tires & update road trajectory curve!
      this.frontLeftWheelPivot.rotation.y = -state.steerAngle;
      this.frontRightWheelPivot.rotation.y = -state.steerAngle;
      this.updatePredictedPaths(state.steerAngle);
    }

    if (state.wipersOn) {
      this.wiperPhase += dt * 4.4;
      const sweep = (Math.sin(this.wiperPhase) * 0.5 + 0.5) * 1.15;
      this.wiperLeft.rotation.z = sweep;
      this.wiperRight.rotation.z = sweep;
    } else {
      this.wiperLeft.rotation.z = 0.05;
      this.wiperRight.rotation.z = 0.05;
    }

    // Headlights
    const hlIntensity = state.headlightsOn ? 18 : 0;
    this.headlightLeft.intensity = hlIntensity;
    this.headlightRight.intensity = hlIntensity;

    // Toggle cockpit vs exterior visibility
    this.cockpitGroup.visible = viewMode === 'cockpit';
    this.exteriorGroup.visible = viewMode === 'chase';

    // Position main camera (tilts naturally with uphill/downhill roadPitch!)
    const driverX = Math.min(0.4, this.spec.width * 0.23);
    const yawLook = -lookOffset * 1.05 + (autoCameraLookOnSteer ? -state.steerAngle * 0.35 : 0);

    if (viewMode === 'cockpit') {
      const localPos = new THREE.Vector3(driverX, this.spec.eyeHeight, 0.08);
      localPos.applyAxisAngle(new THREE.Vector3(0, 1, 0), -state.heading);
      camera.position.set(state.x + localPos.x, vehY + this.spec.eyeHeight, state.z + localPos.z);
      camera.rotation.order = 'YXZ';
      camera.rotation.set(roadPitch + state.pitch - 0.04, -state.heading + yawLook, 0);
    } else if (viewMode === 'hood') {
      const localPos = new THREE.Vector3(0, this.spec.eyeHeight + 0.05, -0.55);
      localPos.applyAxisAngle(new THREE.Vector3(0, 1, 0), -state.heading);
      camera.position.set(state.x + localPos.x, vehY + this.spec.eyeHeight + 0.05, state.z + localPos.z);
      camera.rotation.order = 'YXZ';
      camera.rotation.set(roadPitch - 0.05, -state.heading + yawLook, 0);
    } else {
      // Chase / overhead view (follows hill elevation!)
      const backDist = this.spec.length + 3.2;
      const localPos = new THREE.Vector3(0, 3.2, backDist);
      localPos.applyAxisAngle(new THREE.Vector3(0, 1, 0), -state.heading);
      camera.position.set(state.x + localPos.x, vehY + 3.2 - Math.sin(roadPitch) * backDist, state.z + localPos.z);
      camera.lookAt(
        state.x + Math.sin(state.heading) * 14,
        vehY + 1.0 + Math.sin(roadPitch) * 14,
        state.z - Math.cos(state.heading) * 14,
      );
    }
  }

  public renderMirrors(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    slots: MirrorSlotRects,
  ): void {
    const canvasRect = renderer.domElement.getBoundingClientRect();
    const prevCockpit = this.cockpitGroup.visible;
    const prevExt = this.exteriorGroup.visible;
    const prevGuide = this.spatialGuideGroup.visible;
    // Hide own cockpit & X-ray overlay inside mirror reflections so mirrors stay clean
    this.cockpitGroup.visible = false;
    this.exteriorGroup.visible = false;
    this.spatialGuideGroup.visible = false;

    const pairs: Array<[THREE.PerspectiveCamera, DOMRect | null]> = [
      [this.leftMirrorCam, slots.left],
      [this.centerMirrorCam, slots.center],
      [this.rightMirrorCam, slots.right],
    ];

    renderer.setScissorTest(true);
    for (const [cam, rect] of pairs) {
      if (!rect || rect.width < 10 || rect.height < 10) continue;
      cam.aspect = rect.width / rect.height;
      cam.updateProjectionMatrix();

      // 1. Render rear camera to offscreen texture
      renderer.setRenderTarget(this.mirrorTarget);
      renderer.setScissorTest(false);
      renderer.clear();
      renderer.render(scene, cam);

      // 2. Blit horizontally-flipped quad into the exact CSS mirror slot rectangle
      renderer.setRenderTarget(null);
      renderer.setScissorTest(true);
      const vx = rect.left - canvasRect.left;
      const vy = canvasRect.bottom - rect.bottom;
      renderer.setViewport(vx, vy, rect.width, rect.height);
      renderer.setScissor(vx, vy, rect.width, rect.height);
      renderer.clearDepth();
      renderer.render(this.quadScene, this.quadCam);
    }

    // Restore full viewport
    renderer.setScissorTest(false);
    renderer.setViewport(0, 0, canvasRect.width, canvasRect.height);
    this.cockpitGroup.visible = prevCockpit;
    this.exteriorGroup.visible = prevExt;
    this.spatialGuideGroup.visible = prevGuide;
  }

  public dispose(): void {
    this.mirrorTarget.dispose();
    this.quadMat.dispose();
  }
}
