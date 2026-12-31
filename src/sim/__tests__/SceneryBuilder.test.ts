import { describe, expect, it } from 'vitest';
import {
  computeSafeTerrainY,
  evaluateTerrainVertexRoadLock,
} from '../SceneryBuilder';

describe('SceneryBuilder terrain corridor clearance', () => {
  it('keeps every terrain triangle touching a sloped road strictly below the asphalt even beside a +25m cliff', () => {
    // Straight sloped road running north along x=0, z=0..-100, climbing from y=0 to y=6m (6% grade)
    const segments = [];
    for (let i = 0; i < 20; i++) {
      const z0 = -i * 5;
      const z1 = -(i + 1) * 5;
      segments.push({
        ax: 0,
        az: z0,
        ay: i * 0.3,
        bx: 0,
        bz: z1,
        by: (i + 1) * 0.3,
        halfW: 4.0,
        hasSidewalk: true,
        sampleIdx: i,
      });
    }

    const cellSize = 8;
    const cellDiag = Math.hypot(cellSize, cellSize);

    // Build a grid spanning x=-48..+48, z=-100..0 with a harsh +25m roadside embankment everywhere off-road
    const xs: number[] = [];
    const zs: number[] = [];
    for (let x = -48; x <= 48; x += cellSize) xs.push(x);
    for (let z = -100; z <= 0; z += cellSize) zs.push(z);

    const gridY: number[][] = [];
    for (let r = 0; r < zs.length; r++) {
      const row: number[] = [];
      for (let c = 0; c < xs.length; c++) {
        const vx = xs[c];
        const vz = zs[r];
        const lock = evaluateTerrainVertexRoadLock(vx, vz, segments, cellDiag);
        const y = computeSafeTerrainY(lock, cellDiag, 25.0);
        row.push(y);
      }
      gridY.push(row);
    }

    // Check EVERY terrain cell that overlaps the carriageway or sidewalk (|x| <= 6.0m)
    for (let r = 0; r < zs.length - 1; r++) {
      for (let c = 0; c < xs.length - 1; c++) {
        const x0 = xs[c];
        const x1 = xs[c + 1];
        if (x1 < -6.0 || x0 > 6.0) continue;

        const zMid = (zs[r] + zs[r + 1]) * 0.5;
        const roadYAtMid = (-zMid / 100) * 6.0;

        // Every vertex of any cell touching the road must stay strictly below the asphalt at its z!
        for (const [dr, dc] of [
          [0, 0],
          [0, 1],
          [1, 0],
          [1, 1],
        ] as const) {
          const vz = zs[r + dr];
          const roadYAtVert = (-vz / 100) * 6.0;
          expect(gridY[r + dr][c + dc]).toBeLessThanOrEqual(roadYAtVert - 0.35);
        }

        // Interpolated center of the cell must also remain strictly below road surface
        const cellCenterY =
          (gridY[r][c] + gridY[r][c + 1] + gridY[r + 1][c] + gridY[r + 1][c + 1]) * 0.25;
        expect(cellCenterY).toBeLessThan(roadYAtMid - 0.2);
      }
    }

    // Meanwhile, 48m off-road, the real roadside hill relief must still rise substantially
    const farLock = evaluateTerrainVertexRoadLock(48, -50, segments, cellDiag);
    const farHillY = computeSafeTerrainY(farLock, cellDiag, 20.0);
    expect(farHillY).toBeGreaterThan(3.0 + 10.0);
  });

  it('rises steeply beside Mitsuzawa-style +18m roadside cliffs so hillside PLATEAU buildings never float', () => {
    const segments = [
      {
        ax: 0,
        az: 0,
        ay: 10,
        bx: 0,
        bz: -100,
        by: 10,
        halfW: 5.5,
        hasSidewalk: true,
        sampleIdx: 0,
      },
    ];
    const cellDiag = Math.hypot(8, 8);

    // Road centerline & sidewalk remain strictly below roadY = 10
    for (const x of [0, 5.5, 7.5]) {
      const lock = evaluateTerrainVertexRoadLock(x, -50, segments, cellDiag);
      expect(computeSafeTerrainY(lock, cellDiag, 18.0)).toBeLessThanOrEqual(10 - 0.35);
    }

    // 30m off-road on a +18m cliff (real height y = 28m): terrain should climb close to 28m (not crushed to ~14m!)
    const hillLock = evaluateTerrainVertexRoadLock(30, -50, segments, cellDiag);
    const hillY = computeSafeTerrainY(hillLock, cellDiag, 18.0);
    expect(hillY).toBeGreaterThan(10 + 15.0);
    expect(hillY).toBeLessThanOrEqual(10 + 18.0);
  });
});
