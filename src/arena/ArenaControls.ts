/**
 * Arena controls, detected per device:
 * - Desktop: WASD / arrows drive, the mouse aims, left click / Space fires.
 * - Gamepad: left stick drives, right stick aims (and fires), RT / A fires.
 * - Touch: a floating joystick spawns under the left thumb; touching the
 *   right side aims there and fires while held (a quick tap auto-aims).
 */

const DRIVE_KEYS: Record<string, [number, number]> = {
  w: [0, -1],
  arrowup: [0, -1],
  s: [0, 1],
  arrowdown: [0, 1],
  a: [-1, 0],
  arrowleft: [-1, 0],
  d: [1, 0],
  arrowright: [1, 0],
};

const STICK_RADIUS = 56;
const TAP_MS = 220;
const DEADZONE = 0.2;

export interface Stick {
  // Where the finger first landed and where it is now (client px).
  ox: number;
  oy: number;
  x: number;
  y: number;
}

export interface ControlFrame {
  // Drive vector, length 0..1.
  mx: number;
  my: number;
  // Aim as an angle (stick / touch), or null to aim at the mouse.
  aimAngle: number | null;
  // Fire held.
  firing: boolean;
  // A quick tap on the right side: fire once at the nearest enemy.
  autoFire: boolean;
  // Use a station (E).
  use: boolean;
  // Toggle the full map (M).
  toggleMap: boolean;
}

function isTyping(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element || !element.tagName) {
    return false;
  }
  const tag = element.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || element.isContentEditable;
}

export class ArenaControls {
  public mode: 'desktop' | 'touch';
  // Last mouse position (client px), null until the mouse moves.
  public mouse: { x: number; y: number } | null = null;
  public leftStick: Stick | null = null;
  public rightStick: Stick | null = null;

  private readonly surface: HTMLElement;
  private readonly keys = new Set<string>();
  private mouseDown = false;
  private spaceDown = false;
  private leftId: number | null = null;
  private rightId: number | null = null;
  private rightStart = 0;
  private pendingTap = false;
  private pendingUse = false;
  private pendingMap = false;
  private padAim: number | null = null;
  private enabled = true;

  constructor(surface: HTMLElement) {
    this.surface = surface;
    const coarse = window.matchMedia?.('(pointer: coarse)').matches ?? false;
    const forceTouch = new URLSearchParams(window.location.search).get('touch') === '1';
    this.mode = coarse || forceTouch ? 'touch' : 'desktop';

    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.releaseAll);
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
    window.addEventListener('pointercancel', this.onPointerUp);
    surface.addEventListener('pointerdown', this.onPointerDown);
    surface.addEventListener('contextmenu', (event) => event.preventDefault());
  }

  public destroy(): void {
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.releaseAll);
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    window.removeEventListener('pointercancel', this.onPointerUp);
    this.surface.removeEventListener('pointerdown', this.onPointerDown);
  }

  /** Off while the Hub, questions or a panel is open. */
  public setEnabled(enabled: boolean): void {
    if (!enabled && this.enabled) {
      this.releaseAll();
    }
    this.enabled = enabled;
  }

  public read(): ControlFrame {
    let mx = 0;
    let my = 0;
    this.keys.forEach((key) => {
      const dir = DRIVE_KEYS[key];
      if (dir) {
        mx += dir[0];
        my += dir[1];
      }
    });
    let aimAngle: number | null = null;
    let firing = this.mouseDown || this.spaceDown;

    if (this.leftStick !== null) {
      const dx = this.leftStick.x - this.leftStick.ox;
      const dy = this.leftStick.y - this.leftStick.oy;
      const length = Math.hypot(dx, dy);
      if (length > STICK_RADIUS * DEADZONE) {
        const scale = Math.min(1, length / STICK_RADIUS) / length;
        mx = dx * scale;
        my = dy * scale;
      }
    }
    if (this.rightStick !== null) {
      const dx = this.rightStick.x - this.rightStick.ox;
      const dy = this.rightStick.y - this.rightStick.oy;
      if (Math.hypot(dx, dy) > 12) {
        aimAngle = Math.atan2(dy, dx);
        firing = true;
      } else if (performance.now() - this.rightStart > TAP_MS) {
        // Held still: keep firing where the turret points
        firing = true;
      }
    }

    // Gamepad (first connected pad)
    const pad = this.readPad();
    if (pad !== null) {
      if (Math.hypot(pad.lx, pad.ly) > DEADZONE) {
        mx = pad.lx;
        my = pad.ly;
      }
      if (Math.hypot(pad.rx, pad.ry) > 0.35) {
        this.padAim = Math.atan2(pad.ry, pad.rx);
        aimAngle = this.padAim;
        firing = firing || Math.hypot(pad.rx, pad.ry) > 0.6;
      } else if (this.padAim !== null && this.mouse === null) {
        aimAngle = this.padAim;
      }
      firing = firing || pad.fire;
    }

    const length = Math.hypot(mx, my);
    if (length > 1) {
      mx /= length;
      my /= length;
    }
    const frame: ControlFrame = {
      mx: this.enabled ? mx : 0,
      my: this.enabled ? my : 0,
      aimAngle,
      firing: this.enabled && firing,
      autoFire: this.enabled && this.pendingTap,
      use: this.enabled && this.pendingUse,
      toggleMap: this.pendingMap,
    };
    this.pendingTap = false;
    this.pendingUse = false;
    this.pendingMap = false;
    return frame;
  }

  // --- Keyboard / mouse -----------------------------------------------------

  private onKeyDown = (event: KeyboardEvent): void => {
    if (isTyping(event.target)) {
      return;
    }
    const key = event.key.toLowerCase();
    if (key in DRIVE_KEYS) {
      this.keys.add(key);
      this.mode = 'desktop';
      if (key.startsWith('arrow')) {
        event.preventDefault();
      }
    } else if (key === ' ') {
      this.spaceDown = true;
      event.preventDefault();
    } else if (key === 'e' && !event.repeat) {
      this.pendingUse = true;
    } else if (key === 'm' && !event.repeat) {
      this.pendingMap = true;
    }
  };

  private onKeyUp = (event: KeyboardEvent): void => {
    const key = event.key.toLowerCase();
    this.keys.delete(key);
    if (key === ' ') {
      this.spaceDown = false;
    }
  };

  private onPointerDown = (event: PointerEvent): void => {
    if (event.pointerType === 'mouse') {
      this.mode = 'desktop';
      this.mouse = { x: event.clientX, y: event.clientY };
      if (event.button === 0) {
        this.mouseDown = true;
      }
      return;
    }
    // Touch / pen
    this.mode = 'touch';
    event.preventDefault();
    const leftSide = event.clientX < window.innerWidth / 2;
    const stick: Stick = { ox: event.clientX, oy: event.clientY, x: event.clientX, y: event.clientY };
    if (leftSide && this.leftId === null) {
      this.leftId = event.pointerId;
      this.leftStick = stick;
    } else if (!leftSide && this.rightId === null) {
      this.rightId = event.pointerId;
      this.rightStick = stick;
      this.rightStart = performance.now();
    }
    try {
      this.surface.setPointerCapture?.(event.pointerId);
    } catch {
      // Synthetic or already-released pointer
    }
  };

  private onPointerMove = (event: PointerEvent): void => {
    if (event.pointerType === 'mouse') {
      this.mouse = { x: event.clientX, y: event.clientY };
      return;
    }
    const stick =
      event.pointerId === this.leftId ? this.leftStick : event.pointerId === this.rightId ? this.rightStick : null;
    if (stick === null) {
      return;
    }
    stick.x = event.clientX;
    stick.y = event.clientY;
    // Floating stick: the base follows a thumb that drags past the edge
    const dx = stick.x - stick.ox;
    const dy = stick.y - stick.oy;
    const length = Math.hypot(dx, dy);
    if (stick === this.leftStick && length > STICK_RADIUS * 1.4) {
      stick.ox = stick.x - (dx / length) * STICK_RADIUS * 1.4;
      stick.oy = stick.y - (dy / length) * STICK_RADIUS * 1.4;
    }
  };

  private onPointerUp = (event: PointerEvent): void => {
    if (event.pointerType === 'mouse') {
      if (event.button === 0) {
        this.mouseDown = false;
      }
      return;
    }
    if (event.pointerId === this.leftId) {
      this.leftId = null;
      this.leftStick = null;
    } else if (event.pointerId === this.rightId) {
      const stick = this.rightStick;
      const quick = performance.now() - this.rightStart < TAP_MS;
      if (stick && quick && Math.hypot(stick.x - stick.ox, stick.y - stick.oy) < 12) {
        this.pendingTap = true;
      }
      this.rightId = null;
      this.rightStick = null;
    }
  };

  private releaseAll = (): void => {
    this.keys.clear();
    this.mouseDown = false;
    this.spaceDown = false;
    this.leftId = null;
    this.rightId = null;
    this.leftStick = null;
    this.rightStick = null;
  };

  private readPad(): { lx: number; ly: number; rx: number; ry: number; fire: boolean } | null {
    const pads = navigator.getGamepads?.() ?? [];
    for (const pad of pads) {
      if (!pad || !pad.connected) continue;
      const axis = (i: number): number => pad.axes[i] ?? 0;
      const pressed = (i: number): boolean => pad.buttons[i]?.pressed ?? false;
      return {
        lx: axis(0),
        ly: axis(1),
        rx: axis(2),
        ry: axis(3),
        fire: pressed(0) || pressed(7) || pressed(5),
      };
    }
    return null;
  }
}

export const TOUCH_STICK_RADIUS = STICK_RADIUS;
