import { useRef } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  closestSelectionScope,
  useSelectionScopeIsolation,
} from './useSelectionScopeIsolation';

afterEach(() => {
  cleanup();
  window.getSelection()?.removeAllRanges();
});

function TestWorkspace({ withShadowDocx = false }: { withShadowDocx?: boolean }) {
  const rootRef = useRef<HTMLDivElement>(null);
  useSelectionScopeIsolation(rootRef);

  return (
    <div ref={rootRef} data-testid="workspace-root">
      <header data-testid="shell-header">
        <button type="button">Shell Button</button>
      </header>
      <div data-selection-scope="chat-transcript" data-testid="scope-transcript">
        <p data-testid="transcript-paragraph">Assistant answer body</p>
      </div>
      <div data-selection-scope="chat-composer" data-testid="scope-composer">
        <div
          className="chat-input-editor"
          contentEditable
          suppressContentEditableWarning
          data-testid="composer-editor"
        >
          Draft prompt
        </div>
        <input data-testid="native-input" defaultValue="hello" />
      </div>
      <div data-selection-scope="right-panel" data-testid="scope-right">
        <p data-testid="preview-paragraph">Preview panel content</p>
        {withShadowDocx ? (
          <div
            data-testid="shadow-docx-host"
            ref={(el) => {
              if (!el || el.shadowRoot) return;
              Object.defineProperty(el, 'offsetParent', {
                configurable: true,
                get: () => document.body,
              });
              const shadow = el.attachShadow({ mode: 'open' });
              const wrapper = document.createElement('div');
              wrapper.className = 'docx-wrapper';
              wrapper.textContent = 'Shadow DOCX text';
              shadow.appendChild(wrapper);
            }}
          />
        ) : null}
      </div>
    </div>
  );
}

describe('useSelectionScopeIsolation', () => {
  it('locks sibling scopes during pointer drag and clears on pointerup / blur', () => {
    render(<TestWorkspace />);
    const root = screen.getByTestId('workspace-root');
    const transcriptP = screen.getByTestId('transcript-paragraph');

    fireEvent.pointerDown(transcriptP, { button: 0 });
    expect(root.dataset.draggingSelectionScope).toBe('chat-transcript');

    fireEvent.pointerUp(window);
    expect(root.dataset.draggingSelectionScope).toBeUndefined();

    fireEvent.pointerDown(transcriptP, { button: 0 });
    expect(root.dataset.draggingSelectionScope).toBe('chat-transcript');
    fireEvent(window, new Event('blur'));
    expect(root.dataset.draggingSelectionScope).toBeUndefined();
  });

  it('clears stale selection from another scope on cross-pane pointerdown', () => {
    render(<TestWorkspace />);
    const transcriptP = screen.getByTestId('transcript-paragraph');
    const previewP = screen.getByTestId('preview-paragraph');

    const sel = window.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(transcriptP);
    sel.removeAllRanges();
    sel.addRange(range);
    expect(sel.isCollapsed).toBe(false);

    fireEvent.pointerDown(previewP, { button: 0 });
    expect(sel.rangeCount === 0 || sel.isCollapsed).toBe(true);
    fireEvent.pointerUp(window);
  });

  it('scopes Cmd/Ctrl+A to the active pane and resolves open ShadowRoot hosts', () => {
    render(<TestWorkspace withShadowDocx />);
    const shadowHost = screen.getByTestId('shadow-docx-host');
    const shadowWrapper = shadowHost.shadowRoot!.querySelector('.docx-wrapper')!;

    expect(closestSelectionScope(shadowWrapper)?.dataset.selectionScope).toBe('right-panel');

    fireEvent.pointerDown(screen.getByTestId('preview-paragraph'), { button: 0 });
    fireEvent.pointerUp(window);

    const keyDown = new KeyboardEvent('keydown', {
      key: 'a',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(keyDown);
    expect(keyDown.defaultPrevented).toBe(true);

    const sel = window.getSelection()!;
    expect(sel.toString()).toContain('Shadow DOCX text');
    expect(sel.toString()).not.toContain('Assistant answer body');
  });

  it('leaves native <input> Cmd/Ctrl+A untouched', () => {
    render(<TestWorkspace />);
    const input = screen.getByTestId('native-input') as HTMLInputElement;
    input.focus();

    const keyDown = new KeyboardEvent('keydown', {
      key: 'a',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(keyDown);
    expect(keyDown.defaultPrevented).toBe(false);
  });
});
