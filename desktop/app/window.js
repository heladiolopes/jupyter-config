import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function geometry(preferences, saved, displays, wayland) {
  const primary = displays[0].workArea;
  const position = preferences.remember_position && !wayland &&
    Number.isInteger(saved?.x) && Number.isInteger(saved?.y);
  const display = position && displays.find(({ workArea: area }) =>
    saved.x >= area.x && saved.y >= area.y &&
    saved.x < area.x + area.width && saved.y < area.y + area.height);
  const area = display ? display.workArea : primary;
  function size(key, min) {
    const previous = preferences.remember_size && saved?.[key];
    const value = Number.isInteger(previous) && previous > 0 ? previous : preferences[key];
    return Math.min(area[key], Math.max(min, value));
  }
  const width = size('width', 320);
  const height = size('height', 200);
  const bounds = { width, height };
  if (display) {
    bounds.x = Math.min(saved.x, area.x + area.width - width);
    bounds.y = Math.min(saved.y, area.y + area.height - height);
  }
  return bounds;
}

export function windowState(file, preferences, screen, wayland) {
  let saved;
  try {
    saved = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    // Missing or unreadable state is equivalent to a first launch.
  }
  const displays = [screen.getPrimaryDisplay(), ...screen.getAllDisplays()];
  return {
    bounds: geometry(preferences, saved, displays, wayland),
    maximized: preferences.remember_size && saved?.maximized === true,
    save(win) {
      if (!preferences.remember_size && !preferences.remember_position) return;
      const { width, height, x, y } = win.getNormalBounds();
      const state = {};
      if (preferences.remember_size) Object.assign(state, { width, height, maximized: win.isMaximized() });
      if (preferences.remember_position && !wayland) Object.assign(state, { x, y });
      try {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        const temporary = file + '.' + process.pid;
        writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
        renameSync(temporary, file);
      } catch {
        console.error('JLab Desktop could not save the window dimensions.');
      }
    },
  };
}
