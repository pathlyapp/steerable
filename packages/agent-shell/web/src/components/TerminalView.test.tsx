import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TerminalView } from './TerminalView';

const xterm = vi.hoisted(() => {
  const constructed: Array<{ fontSize?: number }> = [];
  const term = { cols: 80, rows: 24 };
  const fit = vi.fn(() => {
    term.cols = 110;
    term.rows = 28;
  });
  const inputs: Array<(data: string) => void> = [];
  const outputs: Array<ReturnType<typeof vi.fn>> = [];
  return { constructed, term, fit, inputs, outputs };
});

const host = vi.hoisted(() => {
  const listeners = new Set<(payload: { scale: number }) => void>();
  const resize = vi.fn(async () => undefined);
  const ensure = vi.fn(async () => ({
    id: 'pty-1',
    shell: '/bin/zsh',
    pid: 7,
    cwd: '/tmp/repo',
    cols: 80,
    rows: 24,
  }));
  const separate = { id: 'pty-2', closed: new Promise<void>(() => {}) };
  const data = new Set<(event: { sessionId: string; chunk: string }) => void>();
  const exits = new Set<(event: { sessionId: string; code: number }) => void>();
  const spawn = vi.fn(async (_options: object, _signal: AbortSignal) => separate);
  const write = vi.fn();
  return { listeners, resize, ensure, spawn, separate, write, data, exits };
});

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    constructor(options: { fontSize?: number }) {
      xterm.outputs.push(this.write);
      xterm.constructed.push(options);
      xterm.term.cols = this.cols;
      xterm.term.rows = this.rows;
      Object.defineProperty(this, 'cols', {
        get: () => xterm.term.cols,
        set: (value: number) => {
          xterm.term.cols = value;
        },
      });
      Object.defineProperty(this, 'rows', {
        get: () => xterm.term.rows,
        set: (value: number) => {
          xterm.term.rows = value;
        },
      });
    }
    loadAddon() {}
    open() {}
    onData(input: (data: string) => void) {
      xterm.inputs.push(input);
      return { dispose() {} };
    }
    attachCustomKeyEventHandler() {}
    writeln() {}
    write = vi.fn();
    focus() {}
    dispose() {}
    getSelection() {
      return '';
    }
    paste() {}
    clearSelection() {}
    selectAll() {}
  },
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit() {
      xterm.fit();
    }
    proposeDimensions() {
      return { cols: xterm.term.cols, rows: xterm.term.rows };
    }
  },
}));

vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: class {},
}));

vi.mock('@xterm/xterm/css/xterm.css', () => ({}));

vi.mock('@/lib/host-bridge', () => ({
  getHostBridge: () => ({
    terminal: {
      ensure: host.ensure,
      resize: host.resize,
      openSeparate: host.spawn,
      write: host.write,
      onData: (listener: (event: { sessionId: string; chunk: string }) => void) => {
        host.data.add(listener);
        return () => host.data.delete(listener);
      },
      onExit: (listener: (event: { sessionId: string; code: number }) => void) => {
        host.exits.add(listener);
        return () => host.exits.delete(listener);
      },
    },
    onZoomChanged: (callback: (payload: { scale: number }) => void) => {
      host.listeners.add(callback);
      return () => host.listeners.delete(callback);
    },
  }),
}));

afterEach(() => {
  cleanup();
  host.spawn.mockClear();
  host.write.mockClear();
  xterm.inputs.length = 0;
  xterm.outputs.length = 0;
  host.listeners.clear();
  host.resize.mockClear();
  host.ensure.mockClear();
  xterm.fit.mockClear();
  xterm.constructed.length = 0;
  xterm.term.cols = 80;
  xterm.term.rows = 24;
});

describe('TerminalView', () => {
  it('keeps both shells visible, routes their I/O independently and closes only the extra shell', async () => {
    const panel = render(<TerminalView />);
    await screen.findByText(/Terminal · Online/);
    xterm.inputs[0]('read held\r');
    fireEvent.click(screen.getByRole('button', { name: 'New terminal' }));
    await screen.findByText('Separate terminal · Online');
    expect(host.ensure).toHaveBeenCalledTimes(1);
    expect(host.spawn).toHaveBeenCalledTimes(1);
    xterm.inputs[1]('echo hello\r');
    expect(host.write.mock.calls).toEqual([['pty-1', 'read held\r'], ['pty-2', 'echo hello\r']]);
    for (const listener of host.data) {
      listener({ sessionId: 'pty-1', chunk: 'primary output' });
      listener({ sessionId: 'pty-2', chunk: 'separate output' });
    }
    expect(xterm.outputs.map(output => output.mock.calls)).toEqual([[['primary output']], [['separate output']]]);
    fireEvent.click(screen.getByRole('button', { name: 'Close separate terminal' }));
    await screen.findByRole('button', { name: 'New terminal' });
    panel.unmount();
    render(<TerminalView />);
    await screen.findByText(/Terminal · Online/);
    expect(host.ensure).toHaveBeenCalledTimes(2);
    expect(host.spawn.mock.calls[0][1].aborted).toBe(true);
  });

  it('releases a late spawn after the panel closes', async () => {
    let finish!: (session: typeof host.separate) => void;
    host.spawn.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const panel = render(<TerminalView />);
    fireEvent.click(screen.getByRole('button', { name: 'New terminal' }));
    panel.unmount();
    await act(async () => finish(host.separate));
    expect(host.spawn.mock.calls[0][1].aborted).toBe(true);
    expect(host.data.size).toBe(0);
    expect(host.exits.size).toBe(0);
  });

  it('handles shell exit even when the event arrives before the spawn reply', async () => {
    host.spawn.mockResolvedValueOnce({ ...host.separate, closed: Promise.resolve() });
    render(<TerminalView />);
    fireEvent.click(screen.getByRole('button', { name: 'New terminal' }));
    await screen.findByRole('button', { name: 'New terminal' });
    expect(host.spawn).toHaveBeenCalledTimes(1);
    expect(host.ensure).toHaveBeenCalledTimes(1);
  });

  it('缩放后按可见区域重排行列，字号仍是 13', async () => {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    render(<TerminalView />);
    await waitFor(() => expect(host.ensure).toHaveBeenCalled());
    expect(xterm.constructed[0]?.fontSize).toBe(13);
    expect(host.resize).not.toHaveBeenCalled();
    act(() => {
      for (const listener of host.listeners) listener({ scale: 1.5 });
    });
    expect(frames).toHaveLength(1);
    act(() => {
      frames[0]?.(0);
    });
    expect(xterm.fit).toHaveBeenCalled();
    expect(host.resize).toHaveBeenCalledWith('pty-1', 110, 28);
  });
});
