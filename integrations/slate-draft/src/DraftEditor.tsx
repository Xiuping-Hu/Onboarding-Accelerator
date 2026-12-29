'use client';

import { useId, useState, type KeyboardEvent } from 'react';
import { createEditor, Editor, Node, Range, Transforms, type Descendant } from 'slate';
import { withHistory } from 'slate-history';
import {
  Editable,
  ReactEditor,
  Slate,
  useSlate,
  withReact,
  type RenderLeafProps,
} from 'slate-react';
import { allowedText, MAX_DRAFT_LENGTH, toPlainText } from './plain-text.js';

export interface DraftEditorProps {
  initialText?: string;
  onConfirm: (message: string) => void;
}

function paragraphs(text: string) {
  if (typeof text !== 'string' || !allowedText(text)) {
    throw new TypeError('Expected a valid plain-text draft within the character limit.');
  }
  return text.split(/\r\n?|\n/).map((line) => ({ type: 'paragraph', children: [{ text: line }] }));
}

function content(nodes: Descendant[]) {
  return nodes.map((node) => Node.string(node)).join('\n');
}

function fits(editor: Editor, text: string) {
  const replaced =
    editor.selection && Range.isExpanded(editor.selection)
      ? content(editor.getFragment()).length
      : 0;
  return content(editor.children).length - replaced + text.length <= MAX_DRAFT_LENGTH;
}

function createDraft(report: (message: string) => void) {
  const editor = withReact(withHistory(createEditor()));
  const { insertText, insertBreak, insertSoftBreak } = editor;
  function accept(text: string) {
    const ok = fits(editor, text);
    report(ok ? '' : 'This edit exceeds the draft limit.');
    return ok;
  }
  editor.insertText = (text, options) => {
    if (accept(text)) insertText(text, options);
  };
  editor.insertBreak = () => {
    if (accept('\n')) insertBreak();
  };
  editor.insertSoftBreak = () => {
    if (accept('\n')) insertSoftBreak();
  };
  editor.setFragmentData = (data) => {
    if (editor.selection && Range.isExpanded(editor.selection)) {
      data.setData('text/plain', content(editor.getFragment()));
    }
  };
  editor.insertData = (data) => {
    // Never deserialize a clipboard's HTML or application/x-slate-fragment.
    const text = data.getData('text/plain');
    if (!text || !allowedText(text)) {
      report('Paste plain text within the draft limit.');
      return;
    }
    if (accept(text.replace(/\r\n?/g, '\n'))) editor.insertTextData(data);
  };
  // Slate can let a browser insert a character before the model receives it.
  function beforeInput(event: InputEvent) {
    if (
      event.cancelable &&
      !event.isComposing &&
      event.inputType === 'insertText' &&
      event.data &&
      !accept(event.data)
    )
      event.preventDefault();
  }
  return { editor, beforeInput };
}

type Draft = ReturnType<typeof createDraft>['editor'];
type Mark = 'bold' | 'italic';
type Action = Mark | 'undo' | 'redo';
const actions = [
  ['bold', 'Bold', 'Control+B Meta+B'],
  ['italic', 'Italic', 'Control+I Meta+I'],
  ['undo', 'Undo', 'Control+Z Meta+Z'],
  ['redo', 'Redo', 'Control+Shift+Z Meta+Shift+Z Control+Y'],
] as const;

function perform(editor: Draft, action: Action) {
  if (ReactEditor.isComposing(editor)) return;
  if (action === 'undo' || action === 'redo') {
    editor[action]();
    return;
  }
  if (!editor.selection) Transforms.select(editor, Editor.end(editor, []));
  const marks: Partial<Record<Mark, boolean>> = Editor.marks(editor) ?? {};
  if (marks[action]) Editor.removeMark(editor, action);
  else Editor.addMark(editor, action, true);
}

function renderLeaf({ attributes, children, leaf }: RenderLeafProps) {
  if ('bold' in leaf && leaf.bold) children = <strong>{children}</strong>;
  if ('italic' in leaf && leaf.italic) children = <em>{children}</em>;
  return <span {...attributes}>{children}</span>;
}

function Toolbar({ editor, composing }: { editor: Draft; composing: boolean }) {
  const [current, setCurrent] = useState(0);
  const marks: Partial<Record<Mark, boolean>> = Editor.marks(editor) ?? {};
  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    const last = actions.length - 1;
    const index = {
      Home: 0,
      End: last,
      ArrowRight: (current + 1) % actions.length,
      ArrowLeft: (current + last) % actions.length,
    }[event.key];
    if (index === undefined) return;
    event.preventDefault();
    event.currentTarget.querySelectorAll('button')[index]?.focus();
  }
  return (
    <div role="toolbar" aria-label="Draft formatting" onKeyDown={navigate}>
      {actions.map(([action, name, shortcut], index) => {
        const disabled =
          composing ||
          (action === 'undo' && !editor.history.undos.length) ||
          (action === 'redo' && !editor.history.redos.length);
        return (
          <button
            key={action}
            type="button"
            data-action={action}
            aria-keyshortcuts={shortcut}
            aria-disabled={disabled}
            aria-pressed={action === 'bold' || action === 'italic' ? !!marks[action] : undefined}
            tabIndex={current === index ? 0 : -1}
            onFocus={() => setCurrent(index)}
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              if (disabled) return;
              perform(editor, action);
              if (event.detail && !ReactEditor.isFocused(editor)) ReactEditor.focus(editor);
            }}
          >
            {name}
          </button>
        );
      })}
    </div>
  );
}

function DraftControls({
  onConfirm,
  warning,
  beforeInput,
}: Pick<DraftEditorProps, 'onConfirm'> & {
  warning: string;
  beforeInput: (event: InputEvent) => void;
}) {
  const editor = useSlate() as Draft;
  const [composing, setComposing] = useState(false);
  const hint = useId();
  const length = content(editor.children).length;
  const valid = toPlainText(editor.children) !== null;
  function handleKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Enter') event.stopPropagation();
    if (composing || event.nativeEvent.isComposing || event.keyCode === 229) return true;
    if (
      event.altKey ||
      !(event.metaKey || event.ctrlKey) ||
      (event.shiftKey && event.key.toLowerCase() !== 'z')
    )
      return false;
    const action = (
      { b: 'bold', i: 'italic', z: event.shiftKey ? 'redo' : 'undo', y: 'redo' } as const
    )[event.key.toLowerCase()];
    if (!action) return false;
    event.preventDefault();
    event.stopPropagation();
    perform(editor, action);
    return true;
  }
  return (
    <section className="oa-draft" aria-label="Draft editor">
      <Toolbar editor={editor} composing={composing} />
      <Editable
        className="oa-draft-input"
        aria-label="Message draft"
        aria-describedby={hint}
        aria-invalid={!valid && length > 0}
        spellCheck={false}
        autoCorrect="off"
        autoCapitalize="off"
        renderLeaf={renderLeaf}
        onDOMBeforeInput={beforeInput}
        onKeyDown={handleKey}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={() => setComposing(false)}
        onPaste={(event) => {
          event.preventDefault();
          if (!composing) editor.insertData(event.clipboardData);
        }}
        onDrop={(event) => event.preventDefault()}
      />
      <div id={hint} className="oa-draft-hint">
        <span>Only plain text will be copied. Nothing is sent.</span>
        <span>
          {length} / {MAX_DRAFT_LENGTH}
        </span>
      </div>
      <div role="status" className="oa-draft-warning">
        {warning ||
          (!valid && length > 0 ? 'Enter plain text without markup or hidden controls.' : '')}
      </div>
      <button
        type="button"
        className="oa-draft-confirm"
        disabled={composing || !valid}
        onClick={() => {
          if (composing || ReactEditor.isComposing(editor)) return;
          const message = toPlainText(editor.children);
          if (message !== null) onConfirm(message);
        }}
      >
        Use draft
      </button>
    </section>
  );
}

export function DraftEditor({ initialText = '', onConfirm }: DraftEditorProps) {
  const [warning, setWarning] = useState('');
  const [{ editor, beforeInput }] = useState(() => createDraft(setWarning));
  const [initialValue] = useState(() => paragraphs(initialText));
  return (
    <Slate editor={editor} initialValue={initialValue} onValueChange={() => setWarning('')}>
      <DraftControls onConfirm={onConfirm} warning={warning} beforeInput={beforeInput} />
    </Slate>
  );
}
