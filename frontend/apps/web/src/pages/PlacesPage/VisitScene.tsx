import { useEffect, useRef, useState } from 'react';

import { Button } from '@ci/shadcn';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

import type { Visit } from './visitImport';

type Side = 'a' | 'b';
type Props = { before: Visit; after: Visit; selected: string; record: Side; onRecord: (value: Side) => void };

// Tabletop replay only. Never align a headset pose to a recorded room.
export default function VisitScene({ before, after, selected, record, onRecord }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const enter = useRef<(() => Promise<void>) | null>(null);
  const refresh = useRef<((id: string, side: Side) => void) | null>(null);
  const [xr, available] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    const container = host.current!;
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true });
    } catch {
      setMessage('3D is unavailable. Use the room plan.');

      return;
    }

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x10232d);
    const camera = new THREE.PerspectiveCamera(48, 1, 0.01, 30);
    const tabletop = new THREE.Group();
    scene.add(tabletop);
    const points = [before, after].flatMap((v, i) =>
      v.objects.flatMap((o) =>
        o.positionM ? [{ p: new THREE.Vector3(...o.positionM), id: o.objectId, side: i ? 'b' : 'a' }] : [],
      ),
    );
    const bounds = new THREE.Box3().setFromPoints(points.map((o) => o.p));
    const origin = bounds.getCenter(new THREE.Vector3());
    const scale = 0.68 / Math.max(0.25, bounds.getSize(new THREE.Vector3()).length());
    const grid = new THREE.GridHelper(0.96, 12, 0x6499a1, 0x355361);
    grid.position.y = (bounds.min.y - origin.y) * scale - 0.045;
    tabletop.add(grid);
    const geometry = new THREE.SphereGeometry(1, 18, 12);
    const materials = [
      new THREE.MeshBasicMaterial({ color: 0xffc777 }),
      new THREE.MeshBasicMaterial({ color: 0x5fedcc }),
    ];
    const markers = points.map((o) => {
      const dot = new THREE.Mesh(geometry, materials[o.side === 'a' ? 0 : 1]);
      dot.position.copy(o.p).sub(origin).multiplyScalar(scale);
      tabletop.add(dot);

      return { ...o, dot };
    });
    const traceGeometry = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(),
      new THREE.Vector3(),
    ]);
    const traceMaterial = new THREE.LineBasicMaterial({ color: 0xe9f5ff });
    const trace = new THREE.Line(traceGeometry, traceMaterial);
    trace.frustumCulled = false;
    tabletop.add(trace);
    const outline = materials.map(
      (m) =>
        new THREE.MeshBasicMaterial({ color: m.color, wireframe: true, transparent: true, opacity: 0.38 }),
    );
    let active: Side = 'a';
    let focus = '';
    const update = (id: string, side: Side) => {
      active = side;
      focus = id;
      const local = markers.find((m) => m.id === id && m.side === side);
      const other = markers.find((m) => m.id === id && m.side !== side);
      trace.visible = !!local && !!other;
      if (local && other) {
        const positions = traceGeometry.getAttribute('position');
        positions.setXYZ(0, local.dot.position.x, local.dot.position.y, local.dot.position.z);
        positions.setXYZ(1, other.dot.position.x, other.dot.position.y, other.dot.position.z);
        positions.needsUpdate = true;
      }

      for (const m of markers) {
        const ghost = trace.visible && m === other;
        m.dot.visible = m.side === side || ghost;
        m.dot.material = (ghost ? outline : materials)[m.side === 'a' ? 0 : 1]!;
        m.dot.scale.setScalar(ghost ? 0.037 : m.id === id ? 0.032 : 0.015);
      }
    };

    refresh.current = update;
    camera.position.set(0.6, 0.72, 1.08);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    container.append(renderer.domElement);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.minDistance = 0.15;
    controls.maxDistance = 5;
    controls.update();
    const resize = () => {
      if (renderer.xr.isPresenting) {
        return;
      }

      camera.aspect = Math.max(1, container.clientWidth) / Math.max(1, container.clientHeight);
      camera.updateProjectionMatrix();
      renderer.setSize(Math.max(1, container.clientWidth), Math.max(1, container.clientHeight), false);
    };

    const observer = new ResizeObserver(resize);
    observer.observe(container);
    resize();
    let disposed = false;
    let opening = false;
    renderer.xr.enabled = true;
    renderer.xr.setReferenceSpaceType('local');
    const system = navigator.xr;
    void system
      ?.isSessionSupported('immersive-vr')
      .then((ok) => {
        if (!disposed) {
          available(ok);
        }
      })
      .catch(() => undefined);
    const toggle = () => {
      if (disposed || !renderer.xr.isPresenting) {
        return;
      }

      const next = active === 'a' ? 'b' : 'a';
      update(focus, next);
      onRecord(next);
    };

    const controllers = [renderer.xr.getController(0), renderer.xr.getController(1)];
    for (const controller of controllers) {
      controller.addEventListener('select', toggle);
    }

    const restore = () => {
      if (disposed) {
        return;
      }

      tabletop.position.set(0, 0, 0);
      controls.enabled = true;
      controls.reset();
      resize();
    };

    renderer.xr.addEventListener('sessionend', restore);
    enter.current = async () => {
      if (!system || opening || renderer.xr.isPresenting || disposed) {
        return;
      }

      opening = true;
      try {
        const session = await system.requestSession('immersive-vr');
        if (disposed) {
          await session.end();

          return;
        }

        controls.enabled = false;
        tabletop.position.set(0, -0.23, -1.12);
        camera.position.set(0, 0, 0);
        camera.quaternion.identity();
        try {
          await renderer.xr.setSession(session);
        } catch (error) {
          await session.end().catch(() => undefined);
          throw error;
        }

        if (disposed) {
          await session.end().catch(() => undefined);
        }
      } catch {
        if (!disposed) {
          restore();
          setMessage('Could not start VR. Continue in 3D or try again.');
        }
      } finally {
        opening = false;
      }
    };

    renderer.setAnimationLoop(() => {
      if (!disposed) {
        renderer.render(scene, camera);
      }
    });

    return () => {
      disposed = true;
      enter.current = null;
      refresh.current = null;
      observer.disconnect();
      for (const controller of controllers) {
        controller.removeEventListener('select', toggle);
      }

      renderer.xr.removeEventListener('sessionend', restore);
      renderer.setAnimationLoop(null);
      void renderer.xr
        .getSession()
        ?.end()
        .catch(() => undefined);
      controls.dispose();
      geometry.dispose();
      traceGeometry.dispose();
      traceMaterial.dispose();
      for (const m of [...materials, ...outline]) {
        m.dispose();
      }

      grid.dispose();
      renderer.dispose();
      renderer.domElement.remove();
    };
  }, [before, after, onRecord]);
  useEffect(() => refresh.current?.(selected, record), [before, after, selected, record]);

  return (
    <div className="flex flex-col gap-2">
      <div ref={host} className="h-72 w-full overflow-hidden rounded-lg" aria-label="3D room landmarks" />
      <p>
        Amber · A. Mint · B. The solid point is selected. Its outline marks the other visit when recorded.
        Drag to orbit.
      </p>
      {xr && (
        <Button type="button" onClick={() => void enter.current?.()}>
          View in VR
        </Button>
      )}
      {xr && <p>Use the trigger to switch records. This is a tabletop view.</p>}
      {message && <p role="status">{message}</p>}
    </div>
  );
}
