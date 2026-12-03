export interface ProposedPlanStep {
  text: string;
  done: boolean;
}

export interface ParsedProposedPlan {
  /** Wire syntax that produced this plan: `<proposed_plan>` tag or legacy ```` ```plan ```` fence. */
  syntax: 'tag' | 'fence';
  /** Leading `# Title` extracted from the plan body, or null if absent. */
  title: string | null;
  /** Complete trimmed markdown inside the plan block (including any leading `# Title`). */
  markdown: string;
  /** Plan body with the leading `# Title` stripped so card headers do not repeat it. */
  bodyMarkdown: string;
  /** Extracted checklist / bullet / numbered steps (ignoring lines inside nested code fences). */
  steps: ProposedPlanStep[];
  /** Non-step plain lines (kept for legacy simple-list compatibility). */
  notes: string[];
  /** True when the body uses rich Markdown constructs (subheadings, nested code fences, tables, etc.). */
  hasRichMarkdown: boolean;
  /** True when the closing `</proposed_plan>` tag or closing ```` ``` ```` fence has arrived. */
  complete: boolean;
}

export type MessagePlanSegment =
  | { kind: 'markdown'; content: string }
  | { kind: 'plan'; plan: ParsedProposedPlan };

const CHECKBOX_RE = /^(?:[-*+]\s+|\d+[.、)]\s+)?\[([ xX])\]\s+(.*)$/;
const BULLET_RE = /^[-*+]\s+(.*)$/;
const NUMBERED_RE = /^\d+[.、)]\s+(.*)$/;
const OPEN_FENCE_RE = /^(\s*)(`{3,}|~{3,})([^\n]*)$/;
const OPEN_PROPOSED_TAG_RE = /^\s*<proposed_plan>\s*$/i;
const CLOSE_PROPOSED_TAG_RE = /^\s*<\/proposed_plan>\s*$/i;

/**
 * Parse the inner markdown of a `<proposed_plan>` or ```` ```plan ```` block.
 */
export function parseProposedPlanBody(
  raw: string,
): Omit<ParsedProposedPlan, 'syntax' | 'complete'> {
  const normalized = raw.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');

  let title: string | null = null;
  let titleLineIndex = -1;
  const steps: ProposedPlanStep[] = [];
  const notes: string[] = [];
  let hasNestedFence = false;
  let hasSubheading = false;
  let hasTable = false;
  let innerFenceChar: string | null = null;
  let innerFenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (innerFenceChar !== null) {
      const closeRe = new RegExp(`^\\s*${innerFenceChar}{${innerFenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        innerFenceChar = null;
        innerFenceLen = 0;
      }
      continue;
    }

    const fenceMatch = line.match(OPEN_FENCE_RE);
    if (fenceMatch) {
      hasNestedFence = true;
      innerFenceChar = fenceMatch[2]![0]!;
      innerFenceLen = fenceMatch[2]!.length;
      continue;
    }

    if (!trimmed) continue;

    if (/^#\s+/.test(trimmed) && title === null && steps.length === 0 && notes.length === 0) {
      const candidate = trimmed.replace(/^#\s+/, '').trim();
      if (candidate) {
        title = candidate;
        titleLineIndex = i;
        continue;
      }
    }

    if (/^#{2,6}\s+/.test(trimmed)) {
      hasSubheading = true;
      notes.push(trimmed);
      continue;
    }

    if (/^\|.+\|$/.test(trimmed)) {
      hasTable = true;
      notes.push(trimmed);
      continue;
    }

    const checkbox = trimmed.match(CHECKBOX_RE);
    if (checkbox) {
      const text = checkbox[2]!.trim();
      if (text) steps.push({ text, done: checkbox[1] !== ' ' });
      continue;
    }

    const bullet = trimmed.match(BULLET_RE) ?? trimmed.match(NUMBERED_RE);
    if (bullet) {
      const text = bullet[1]!.trim();
      if (text) steps.push({ text, done: false });
      continue;
    }

    notes.push(trimmed);
  }

  const markdown = normalized.trim();
  const bodyLines =
    titleLineIndex >= 0
      ? [...lines.slice(0, titleLineIndex), ...lines.slice(titleLineIndex + 1)]
      : lines;
  const bodyMarkdown = bodyLines.join('\n').trim();
  const hasRichMarkdown =
    hasNestedFence ||
    hasSubheading ||
    hasTable ||
    (notes.length > 0 && steps.length === 0) ||
    notes.some((n) => n.length > 100 || /`[^`]+`|\*\*[^*]+\*\*/.test(n));

  return {
    title,
    markdown,
    bodyMarkdown,
    steps,
    notes,
    hasRichMarkdown,
  };
}

/**
 * Split an assistant message into ordinary Markdown segments and structured
 * proposed-plan segments (`<proposed_plan>...</proposed_plan>` or legacy ```` ```plan ````).
 *
 * Literal `<proposed_plan>` examples inside outer code fences are ignored so
 * discussions about the tag syntax never trigger false plan cards.
 */
export function splitMessageWithProposedPlans(text: string): MessagePlanSegment[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const segments: MessagePlanSegment[] = [];

  let markdownBuf: string[] = [];
  let outerFenceChar: string | null = null;
  let outerFenceLen = 0;

  let activePlanMode: 'tag' | 'fence' | null = null;
  let planFenceChar = '`';
  let planFenceLen = 3;
  let planInnerFenceChar: string | null = null;
  let planInnerFenceLen = 0;
  let planBuf: string[] = [];

  const flushMarkdown = () => {
    if (markdownBuf.length === 0) return;
    const joined = markdownBuf.join('\n');
    if (joined.trim().length > 0) {
      segments.push({ kind: 'markdown', content: joined });
    }
    markdownBuf = [];
  };

  const emitPlan = (syntax: 'tag' | 'fence', complete: boolean) => {
    const rawPlan = planBuf.join('\n');
    planBuf = [];
    const parsed = parseProposedPlanBody(rawPlan);
    if (!parsed.markdown && parsed.steps.length === 0 && complete) {
      return;
    }
    segments.push({
      kind: 'plan',
      plan: {
        syntax,
        complete,
        ...parsed,
      },
    });
  };

  for (const line of lines) {
    if (activePlanMode === 'tag') {
      if (planInnerFenceChar !== null) {
        const closeInner = new RegExp(`^\\s*${planInnerFenceChar}{${planInnerFenceLen},}\\s*$`);
        if (closeInner.test(line)) {
          planInnerFenceChar = null;
          planInnerFenceLen = 0;
        }
        planBuf.push(line);
        continue;
      }
      const openInner = line.match(OPEN_FENCE_RE);
      if (openInner) {
        planInnerFenceChar = openInner[2]![0]!;
        planInnerFenceLen = openInner[2]!.length;
        planBuf.push(line);
        continue;
      }
      if (CLOSE_PROPOSED_TAG_RE.test(line)) {
        emitPlan('tag', true);
        activePlanMode = null;
        continue;
      }
      planBuf.push(line);
      continue;
    }

    if (activePlanMode === 'fence') {
      const closePlanFence = new RegExp(`^\\s*${planFenceChar}{${planFenceLen},}\\s*$`);
      if (closePlanFence.test(line)) {
        emitPlan('fence', true);
        activePlanMode = null;
        continue;
      }
      planBuf.push(line);
      continue;
    }

    // Outside any plan block: track ordinary code fences so `<proposed_plan>` inside
    // an example code block is treated as literal code, not a plan card.
    if (outerFenceChar !== null) {
      const closeOuter = new RegExp(`^\\s*${outerFenceChar}{${outerFenceLen},}\\s*$`);
      if (closeOuter.test(line)) {
        outerFenceChar = null;
        outerFenceLen = 0;
      }
      markdownBuf.push(line);
      continue;
    }

    if (OPEN_PROPOSED_TAG_RE.test(line)) {
      flushMarkdown();
      activePlanMode = 'tag';
      planInnerFenceChar = null;
      planInnerFenceLen = 0;
      planBuf = [];
      continue;
    }

    const fenceMatch = line.match(OPEN_FENCE_RE);
    if (fenceMatch) {
      const marker = fenceMatch[2]!;
      const info = fenceMatch[3]!.trim().toLowerCase();
      if (info === 'plan') {
        flushMarkdown();
        activePlanMode = 'fence';
        planFenceChar = marker[0]!;
        planFenceLen = marker.length;
        planBuf = [];
        continue;
      }
      outerFenceChar = marker[0]!;
      outerFenceLen = marker.length;
      markdownBuf.push(line);
      continue;
    }

    markdownBuf.push(line);
  }

  if (activePlanMode !== null) {
    emitPlan(activePlanMode, false);
  }
  flushMarkdown();

  return segments;
}

/**
 * Extract all structured plans emitted in an assistant message.
 */
export function extractProposedPlans(text: string): ParsedProposedPlan[] {
  return splitMessageWithProposedPlans(text)
    .filter((seg): seg is { kind: 'plan'; plan: ParsedProposedPlan } => seg.kind === 'plan')
    .map((seg) => seg.plan);
}

/**
 * Return the latest non-empty proposed plan in an assistant message, or null if none.
 */
export function extractLatestProposedPlan(text: string): ParsedProposedPlan | null {
  const plans = extractProposedPlans(text).filter(
    (plan) => plan.markdown.length > 0 || plan.steps.length > 0,
  );
  return plans.length > 0 ? plans[plans.length - 1]! : null;
}
