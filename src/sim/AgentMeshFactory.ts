import * as THREE from 'three';
import type { TrafficAgent } from '../types/sim';

export interface AgentVisual {
  group: THREE.Group;
  hazardMat?: THREE.MeshStandardMaterial;
  brakeMat?: THREE.MeshStandardMaterial;
}

export function createAgentVisual(agent: TrafficAgent, isRain: boolean): AgentVisual {
  const group = new THREE.Group();

  if (agent.kind === 'parked_truck') {
    // Japanese 2-ton white delivery truck
    const cab = new THREE.Mesh(
      new THREE.BoxGeometry(agent.width * 0.94, 1.6, 1.5),
      new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.45 }),
    );
    cab.position.set(0, 1.15, -agent.length / 2 + 0.85);
    group.add(cab);

    const cargo = new THREE.Mesh(
      new THREE.BoxGeometry(agent.width, 2.15, agent.length - 1.55),
      new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.6 }),
    );
    cargo.position.set(0, 1.5, 0.72);
    group.add(cargo);

    // Delivery stripe
    const stripe = new THREE.Mesh(
      new THREE.BoxGeometry(agent.width + 0.03, 0.28, agent.length - 1.6),
      new THREE.MeshStandardMaterial({ color: 0x0284c7 }),
    );
    stripe.position.set(0, 1.5, 0.72);
    group.add(stripe);

    const hazardMat = new THREE.MeshStandardMaterial({
      color: 0xf59e0b,
      emissive: 0xf59e0b,
      emissiveIntensity: 1.4,
    });
    const hLeft = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.16, 0.08), hazardMat);
    hLeft.position.set(-agent.width * 0.36, 0.65, agent.length / 2 + 0.01);
    const hRight = hLeft.clone();
    hRight.position.x = agent.width * 0.36;
    group.add(hLeft, hRight);

    addWheels(group, agent.width, agent.length);
    return { group, hazardMat };
  }

  if (
    agent.kind === 'parked_car' ||
    agent.kind === 'oncoming_car' ||
    agent.kind === 'lead_car' ||
    agent.kind === 'rear_car'
  ) {
    const bodyMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(agent.color),
      roughness: 0.35,
      metalness: 0.25,
    });
    const lower = new THREE.Mesh(
      new THREE.BoxGeometry(agent.width, 0.74, agent.length),
      bodyMat,
    );
    lower.position.y = 0.62;
    group.add(lower);

    const cabin = new THREE.Mesh(
      new THREE.BoxGeometry(agent.width * 0.86, 0.58, agent.length * 0.52),
      new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.2, metalness: 0.4 }),
    );
    cabin.position.set(0, 1.22, 0.12);
    group.add(cabin);

    // Front headlights (-Z)
    const headMat = new THREE.MeshStandardMaterial({
      color: 0xfef9c3,
      emissive: 0xfef08a,
      emissiveIntensity: 1.2,
    });
    const hl1 = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.16, 0.08), headMat);
    hl1.position.set(-agent.width * 0.34, 0.7, -agent.length / 2 - 0.01);
    const hl2 = hl1.clone();
    hl2.position.x = agent.width * 0.34;
    group.add(hl1, hl2);

    // Rear brake lights (+Z)
    const brakeMat = new THREE.MeshStandardMaterial({
      color: 0x991b1b,
      emissive: 0xef4444,
      emissiveIntensity: 0.25,
    });
    const br1 = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.16, 0.08), brakeMat);
    br1.position.set(-agent.width * 0.34, 0.72, agent.length / 2 + 0.01);
    const br2 = br1.clone();
    br2.position.x = agent.width * 0.34;
    group.add(br1, br2);

    // Hazard lights
    const hazardMat = new THREE.MeshStandardMaterial({
      color: 0xf59e0b,
      emissive: 0xf59e0b,
      emissiveIntensity: 0,
    });
    const hz1 = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.14, 0.09), hazardMat);
    hz1.position.set(-agent.width * 0.42, 0.56, agent.length / 2 + 0.02);
    const hz2 = hz1.clone();
    hz2.position.x = agent.width * 0.42;
    group.add(hz1, hz2);

    addWheels(group, agent.width, agent.length);
    return { group, hazardMat, brakeMat };
  }

  if (agent.kind === 'cyclist') {
    const wheelMat = new THREE.MeshStandardMaterial({ color: 0x1e293b });
    const wheelGeo = new THREE.TorusGeometry(0.32, 0.045, 8, 16);
    const frontWheel = new THREE.Mesh(wheelGeo, wheelMat);
    frontWheel.rotation.y = Math.PI / 2;
    frontWheel.position.set(0, 0.34, -0.58);
    const rearWheel = frontWheel.clone();
    rearWheel.position.z = 0.58;
    group.add(frontWheel, rearWheel);

    const frame = new THREE.Mesh(
      new THREE.BoxGeometry(0.08, 0.55, 1.15),
      new THREE.MeshStandardMaterial({ color: 0xd97706 }),
    );
    frame.position.set(0, 0.62, 0);
    group.add(frame);

    // Front basket (mamachari / student bicycle cue)
    const basket = new THREE.Mesh(
      new THREE.BoxGeometry(0.32, 0.24, 0.26),
      new THREE.MeshStandardMaterial({ color: 0x475569 }),
    );
    basket.position.set(0, 0.92, -0.58);
    group.add(basket);

    // Rider torso & head
    const torso = new THREE.Mesh(
      new THREE.BoxGeometry(0.38, 0.62, 0.26),
      new THREE.MeshStandardMaterial({ color: new THREE.Color(agent.color) }),
    );
    torso.position.set(0, 1.16, 0.08);
    torso.rotation.x = 0.2;
    const head = new THREE.Mesh(
      new THREE.SphereGeometry(0.15, 10, 10),
      new THREE.MeshStandardMaterial({ color: 0xf1c27d }),
    );
    head.position.set(0, 1.58, -0.02);
    group.add(torso, head);
    return { group };
  }

  // Pedestrian / High school student
  const legs = new THREE.Mesh(
    new THREE.BoxGeometry(0.32, 0.72, 0.2),
    new THREE.MeshStandardMaterial({ color: 0x1e293b }),
  );
  legs.position.y = 0.36;
  const torso = new THREE.Mesh(
    new THREE.BoxGeometry(0.4, 0.58, 0.24),
    new THREE.MeshStandardMaterial({ color: new THREE.Color(agent.color) }),
  );
  torso.position.y = 1.02;
  const head = new THREE.Mesh(
    new THREE.SphereGeometry(0.145, 10, 10),
    new THREE.MeshStandardMaterial({ color: 0xf1c27d }),
  );
  head.position.y = 1.48;
  group.add(legs, torso, head);

  if (agent.kind === 'student') {
    // School backpack
    const bag = new THREE.Mesh(
      new THREE.BoxGeometry(0.3, 0.38, 0.15),
      new THREE.MeshStandardMaterial({ color: 0x334155 }),
    );
    bag.position.set(0, 1.02, 0.18);
    group.add(bag);
  }

  if (isRain) {
    // Clear vinyl umbrella (Japanese rainy street realism!)
    const umbrella = new THREE.Mesh(
      new THREE.ConeGeometry(0.55, 0.22, 10),
      new THREE.MeshStandardMaterial({
        color: 0xe2e8f0,
        transparent: true,
        opacity: 0.72,
      }),
    );
    umbrella.position.y = 1.84;
    group.add(umbrella);
  }

  return { group };
}

function addWheels(group: THREE.Group, width: number, length: number): void {
  const wheelMat = new THREE.MeshStandardMaterial({ color: 0x111827, roughness: 0.9 });
  const wheelGeo = new THREE.CylinderGeometry(0.32, 0.32, 0.24, 12);
  wheelGeo.rotateZ(Math.PI / 2);

  const offsets: [number, number][] = [
    [-width / 2, -length * 0.32],
    [width / 2, -length * 0.32],
    [-width / 2, length * 0.32],
    [width / 2, length * 0.32],
  ];
  for (const [x, z] of offsets) {
    const w = new THREE.Mesh(wheelGeo, wheelMat);
    w.position.set(x, 0.32, z);
    group.add(w);
  }
}
