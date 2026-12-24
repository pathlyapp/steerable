import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalPromptRequest } from '@/lib/host-bridge';
import { ChatInput } from './ChatInput';
import { ApprovalPromptProvider } from './ApprovalPromptProvider';

afterEach(() => {
  cleanup();
  delete (window as { steerableHost?: unknown }).steerableHost;
});

function installBridge(pendingRequests: ApprovalPromptRequest[] = []) {
  const listeners = new Set<(request: ApprovalPromptRequest) => void>();
  const decide = vi.fn().mockResolvedValue(undefined);
  const pending = vi.fn().mockResolvedValue(pendingRequests);
  (window as { steerableHost?: unknown }).steerableHost = {
    readClipboardText: vi.fn().mockResolvedValue('pasted'),
    approval: {
      onRequest: (callback: (request: ApprovalPromptRequest) => void) => {
        listeners.add(callback);
        return () => listeners.delete(callback);
      },
      decide,
      pending,
    },
  };
  return {
    decide,
    pending,
    emit: (request: ApprovalPromptRequest) => {
      for (const callback of listeners) callback(request);
    },
  };
}

const REQUEST: ApprovalPromptRequest = {
  requestId: 'approval-1',
  toolName: 'local_exec_shell',
  arguments: { command: 'pwd' },
  mode: 'read',
  category: 'local_exec_shell',
  round: 1,
};

function renderComposer() {
  render(
    <ApprovalPromptProvider>
      <ChatInput value="" onChange={vi.fn()} onSubmit={vi.fn()} />
    </ApprovalPromptProvider>,
  );
}

describe('ApprovalPromptProvider', () => {
  it('replaces the composer and restores it after a decision', () => {
    const bridge = installBridge();
    renderComposer();
    expect(screen.getByTestId('chat-composer')).toBeTruthy();

    act(() => bridge.emit(REQUEST));

    expect(screen.queryByTestId('chat-composer')).toBeNull();
    expect(screen.getByTestId('approval-composer')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(screen.getByText('Allow once'));
    expect(bridge.decide).toHaveBeenCalledWith({
      requestId: 'approval-1',
      kind: 'allow_once',
    });
    expect(screen.getByTestId('chat-composer')).toBeTruthy();
  });

  it('restores the draft and accepts a desktop paste after approval', async () => {
    const bridge = installBridge();
    const onChange = vi.fn();
    render(
      <ApprovalPromptProvider>
        <ChatInput value="draft" onChange={onChange} onSubmit={vi.fn()} />
      </ApprovalPromptProvider>,
    );
    fireEvent.compositionStart(screen.getByRole('textbox'));
    act(() => bridge.emit(REQUEST));
    fireEvent.click(screen.getByText('Allow once'));

    const editor = screen.getByRole('textbox');
    expect(editor.textContent).toBe('draft');
    editor.focus();
    const selection = window.getSelection()!;
    selection.selectAllChildren(editor);
    selection.collapseToEnd();
    fireEvent.keyDown(editor, { key: 'v', ctrlKey: true });
    await waitFor(() => expect(onChange).toHaveBeenCalledWith('draftpasted'));
  });

  it('restores an approval request after the renderer remounts', async () => {
    const bridge = installBridge([REQUEST]);
    renderComposer();

    expect(await screen.findByTestId('approval-composer')).toBeTruthy();
    expect(screen.queryByTestId('chat-composer')).toBeNull();
    expect(bridge.pending).toHaveBeenCalledOnce();
  });

  it('binds an unscoped prompt to the open chat and hides it elsewhere', () => {
    window.location.hash = '#/agent/chat-a';
    const bridge = installBridge();
    const { rerender } = render(
      <ApprovalPromptProvider>
        <ChatInput chatId="chat-b" value="" onChange={vi.fn()} onSubmit={vi.fn()} />
      </ApprovalPromptProvider>,
    );
    act(() => bridge.emit(REQUEST));

    expect(screen.queryByTestId('approval-composer')).toBeNull();
    expect(screen.getByTestId('chat-composer')).toBeTruthy();

    rerender(
      <ApprovalPromptProvider>
        <ChatInput chatId="chat-a" value="" onChange={vi.fn()} onSubmit={vi.fn()} />
      </ApprovalPromptProvider>,
    );
    expect(screen.getByTestId('approval-composer')).toBeTruthy();
    window.location.hash = '';
  });

  it('hides a prompt that belongs to another chat', () => {
    const bridge = installBridge();
    const { rerender } = render(
      <ApprovalPromptProvider>
        <ChatInput chatId="chat-b" value="" onChange={vi.fn()} onSubmit={vi.fn()} />
      </ApprovalPromptProvider>,
    );
    act(() => bridge.emit({ ...REQUEST, chatId: 'chat-a' }));

    expect(screen.queryByTestId('approval-composer')).toBeNull();
    expect(screen.getByTestId('chat-composer')).toBeTruthy();

    rerender(
      <ApprovalPromptProvider>
        <ChatInput chatId="chat-a" value="" onChange={vi.fn()} onSubmit={vi.fn()} />
      </ApprovalPromptProvider>,
    );

    expect(screen.getByTestId('approval-composer')).toBeTruthy();
    expect(screen.getByText(/local_exec_shell/)).toBeTruthy();
  });

  it('decides only the prompt belonging to this chat', () => {
    const bridge = installBridge();
    render(
      <ApprovalPromptProvider>
        <ChatInput chatId="chat-a" value="" onChange={vi.fn()} onSubmit={vi.fn()} />
      </ApprovalPromptProvider>,
    );
    act(() => {
      bridge.emit({ ...REQUEST, chatId: 'chat-b', requestId: 'approval-b' });
      bridge.emit({ ...REQUEST, chatId: 'chat-a', requestId: 'approval-a' });
    });

    fireEvent.click(screen.getByText('Allow once'));
    expect(bridge.decide).toHaveBeenCalledWith({
      requestId: 'approval-a',
      kind: 'allow_once',
    });
    expect(screen.getByTestId('chat-composer')).toBeTruthy();
  });

  it('clears concurrent folder-grant sibling prompts in one decision without flashing a second card', () => {
    const bridge = installBridge();
    render(
      <ApprovalPromptProvider>
        <ChatInput chatId="chat-a" value="" onChange={vi.fn()} onSubmit={vi.fn()} />
      </ApprovalPromptProvider>,
    );
    act(() => {
      bridge.emit({
        ...REQUEST,
        chatId: 'chat-a',
        requestId: 'approval-dir-1',
        toolName: 'local_write_file',
        arguments: { path: '/tmp/outside/_review/a.md', content: 'a' },
        suggestedDirectoryGrant: '/tmp/outside/_review',
      });
      bridge.emit({
        ...REQUEST,
        chatId: 'chat-a',
        requestId: 'approval-dir-2',
        toolName: 'local_write_file',
        arguments: { path: '/tmp/outside/_review/sub/b.md', content: 'b' },
        suggestedDirectoryGrant: '/tmp/outside/_review/sub',
      });
    });

    expect(screen.getByTestId('approval-composer')).toBeTruthy();
    expect(screen.getByText('1 more awaiting approval')).toBeTruthy();

    fireEvent.click(screen.getByTestId('approval-grant-directory'));
    expect(bridge.decide).toHaveBeenCalledWith({
      requestId: 'approval-dir-1',
      kind: 'allow_once',
      grantDirectory: '/tmp/outside/_review',
    });
    expect(screen.queryByTestId('approval-composer')).toBeNull();
    expect(screen.getByTestId('chat-composer')).toBeTruthy();
  });
});
