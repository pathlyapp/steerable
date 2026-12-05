import { useCallback, useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { LuListTodo, LuPlus } from 'react-icons/lu';
import '@xterm/xterm/css/xterm.css';
import { DockHeaderButton, DockPanelHeader } from '@/components/DockPanelHeader';
import { getHostBridge } from '@/lib/host-bridge';
import { BRAND_NAME } from '@/brand';
import { t } from '@/i18n';

interface TerminalViewProps {
  onClose?: () => void;
  onShowTaskProcess?: () => void;
  taskProcessTitle?: string;
}

/** Keep the shared primary visible while the user works in a separate shell. */
export function TerminalView(props: TerminalViewProps) {
  const [separateOpen, setSeparateOpen] = useState(false);
  const closeSeparate = useCallback(() => setSeparateOpen(false), []);
  const terminal = getHostBridge()?.terminal;
  return (
    <div className="flex h-full w-full flex-col bg-[#0b0b0c]">
      <TerminalPane
        {...props}
        onNewTerminal={terminal?.openSeparate && !separateOpen ? () => setSeparateOpen(true) : undefined}
      />
      {separateOpen && <TerminalPane onEndSeparate={closeSeparate} />}
    </div>
  );
}

function TerminalPane({
  onClose,
  onShowTaskProcess,
  taskProcessTitle,
  onNewTerminal,
  onEndSeparate,
}: TerminalViewProps & { onNewTerminal?: () => void; onEndSeparate?: () => void }) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [status, setStatus] = useState<'starting' | 'ready' | 'exited' | 'error'>('starting');
  const [statusMsg, setStatusMsg] = useState<string>('');

  useEffect(() => {
    if (!containerRef.current) return;
    const bridge = getHostBridge();
    const terminal = bridge?.terminal;
    if (!terminal) {
      setStatus('error');
      setStatusMsg(t('The host terminal is unavailable'));
      return;
    }

    const term = new Terminal({
      fontFamily:
        'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
      fontSize: 13,
      lineHeight: 1.2,
      cursorBlink: true,
      cursorStyle: 'bar',
      convertEol: true,
      scrollback: 5000,
      // macOS 上让 Option 当 Meta（习惯用 alt+f/b 在词间跳转）
      macOptionIsMeta: true,
      // 鼠标右键弹系统菜单时会偷走 selection，关掉
      rightClickSelectsWord: true,
      theme: {
        background: '#0b0b0c',
        foreground: '#e6e6e6',
        cursor: '#e6e6e6',
        selectionBackground: '#3a3d41',
      },
      allowProposedApi: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    term.open(containerRef.current);
    fit.fit();

    // xterm 渲染在 canvas 上，应用菜单的 copy/paste role 抓不到选区。自己拦截：
    //   Cmd/Ctrl+C  → 有选区就复制，否则放行（让 xterm 走默认 ^C 发 SIGINT）
    //   Cmd+V / Ctrl+Shift+V → 从剪贴板读出来 paste 到 PTY
    //   Cmd/Ctrl+A  → 全选
    const isMac = navigator.platform.toUpperCase().includes('MAC');
    // WKWebView's navigator.clipboard.readText() is empty or prompts; the
    // desktop host reads the OS pasteboard directly.
    const pasteFromClipboard = () => {
      const readText = bridge?.readClipboardText
        ? () => bridge.readClipboardText!()
        : () => navigator.clipboard.readText();
      void readText()
        .then((text) => {
          if (text) term.paste(text);
        })
        .catch(() => {});
    };
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') return true;
      const mod = isMac ? event.metaKey : event.ctrlKey;
      const key = event.key.toLowerCase();

      if (mod && key === 'c') {
        const sel = term.getSelection();
        if (sel) {
          void navigator.clipboard.writeText(sel).catch(() => {});
          term.clearSelection();
          return false;
        }
        return true;
      }
      if (
        (isMac && mod && key === 'v') ||
        (!isMac && event.ctrlKey && event.shiftKey && key === 'v')
      ) {
        event.preventDefault();
        pasteFromClipboard();
        return false;
      }
      if (mod && key === 'a' && !event.shiftKey) {
        term.selectAll();
        return false;
      }
      return true;
    });

    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
      const sel = term.getSelection();
      if (sel) {
        void navigator.clipboard.writeText(sel).catch(() => {});
        term.clearSelection();
      } else {
        pasteFromClipboard();
      }
    };
    containerRef.current.addEventListener('contextmenu', onContextMenu);

    const controller = new AbortController();
    let sessionId: string | null = null;
    let pending: Array<{ sessionId: string; chunk: string }> | null = [];
    const offData = terminal.onData((event) => {
      if (pending) pending.push(event);
      else if (event.sessionId === sessionId) term.write(event.chunk);
    });
    const offExit = terminal.onExit((event) => {
      if (event.sessionId !== sessionId) return;
      sessionId = null;
      setStatus('exited');
      term.writeln(`\r\n\x1b[33m[process exited with code ${event.code}]\x1b[0m`);
    });

    (async () => {
      try {
        const dims = fit.proposeDimensions();
        const options = { cols: dims?.cols, rows: dims?.rows };
        let banner: string | undefined;
        if (onEndSeparate) {
          if (!terminal.openSeparate) throw new Error(t('This host does not support separate terminal panels.'));
          const session = await terminal.openSeparate(options, controller.signal);
          if (controller.signal.aborted) return;
          sessionId = session.id;
          void session.closed.then(() => {
            if (!controller.signal.aborted) onEndSeparate();
          });
          term.focus();
        } else {
          const session = await terminal.ensure(options);
          if (controller.signal.aborted) return;
          sessionId = session.id;
          banner = `\x1b[90m[agent-shell] ${session.shell} pid=${session.pid} cwd=${session.cwd}\x1b[0m`;
        }
        for (const event of pending ?? []) {
          if (event.sessionId === sessionId) term.write(event.chunk);
        }
        pending = null;
        if (banner) term.writeln(banner);
        setStatus('ready');
      } catch (err) {
        pending = null;
        if (controller.signal.aborted) return;
        setStatus('error');
        setStatusMsg(err instanceof Error ? err.message : String(err));
      }
    })();

    const inputDisposable = term.onData((data) => {
      if (sessionId) {
        void terminal.write(sessionId, data);
      }
    });

    const handleResize = () => {
      try {
        fit.fit();
        if (sessionId) {
          void terminal.resize(sessionId, term.cols, term.rows);
        }
      } catch {
        // ignore
      }
    };
    window.addEventListener('resize', handleResize);
    const ro = new ResizeObserver(handleResize);
    ro.observe(containerRef.current);
    // Webview zoom changes CSS pixel size without a window resize on WKWebView.
    const offZoom = bridge.onZoomChanged?.(() => {
      requestAnimationFrame(() => handleResize());
    });

    const containerEl = containerRef.current;
    return () => {
      controller.abort();
      sessionId = null;
      offZoom?.();
      window.removeEventListener('resize', handleResize);
      containerEl?.removeEventListener('contextmenu', onContextMenu);
      ro.disconnect();
      offData?.();
      offExit?.();
      inputDisposable.dispose();
      term.dispose();
    };
  }, [onEndSeparate]);

  const statusLabel =
    status === 'starting'
      ? t('Starting…')
      : status === 'ready'
        ? t('Online')
        : status === 'exited' ? t('Exited') : t('Error: {message}', { message: statusMsg });

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <DockPanelHeader
        title={onEndSeparate
          ? t('Separate terminal · {status}', { status: statusLabel })
          : t('{brand} · Terminal · {status}', { brand: BRAND_NAME, status: statusLabel })}
        onClose={onEndSeparate ?? onClose}
        closeLabel={onEndSeparate ? t('Close separate terminal') : t('Close terminal panel')}
        actions={<>
          {onNewTerminal && (
            <DockHeaderButton
              icon={<LuPlus className="h-3 w-3" />}
              label={t('New terminal')}
              title={t('Open a separate shell for this panel')}
              onClick={onNewTerminal}
            />
          )}
          {onShowTaskProcess && (
            <DockHeaderButton
              icon={<LuListTodo className="h-3 w-3" />}
              label={t('Background tasks')}
              title={
                taskProcessTitle
                  ? t('Switch to background reasoning: {title}', { title: taskProcessTitle })
                  : t('Switch to background reasoning')
              }
              onClick={onShowTaskProcess}
            />
          )}
        </>}
      />
      <div ref={containerRef} className="flex-1 overflow-hidden p-2" />
    </div>
  );
}
