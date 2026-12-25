import { SSR_HYDRATION_ID_PREFIX } from '@modern-js/utils/universal/constants';

type TokenizerState =
  | 'data'
  | 'tag-open'
  | 'start-tag-name'
  | 'before-attribute-name'
  | 'attribute-name'
  | 'after-attribute-name'
  | 'before-attribute-value'
  | 'attribute-value-double-quoted'
  | 'attribute-value-single-quoted'
  | 'attribute-value-unquoted'
  | 'self-closing-start-tag'
  | 'end-tag-name'
  | 'after-end-tag-name'
  | 'markup-declaration'
  | 'declaration'
  | 'comment'
  | 'bogus-comment'
  | 'raw-text'
  | 'raw-end-tag';

type OpenElement = {
  tagName: string;
  isContinuationContainer: boolean;
  isSegmentTableWrapper: boolean;
};

const VOID_ELEMENTS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

const RAW_TEXT_ELEMENTS = new Set([
  'iframe',
  'noembed',
  'noframes',
  'script',
  'style',
  'textarea',
  'title',
  'xmp',
]);

const REACT_SEGMENT_ID_PATTERN = new RegExp(
  `^${SSR_HYDRATION_ID_PREFIX}S:[0-9a-f]+$`,
);

const TABLE_SEGMENT_CHILDREN = new Set(['tbody', 'tr', 'colgroup']);

// `consumeRawText()` tests the last four chars after every char, so it reports
// a call as soon as the last letter of its name arrives: `\b` always holds at
// the end of that window. For a run of chars, searching the previous tail plus
// the run for the bare name gives the same result.
const CONTINUATION_PROTOCOL_CALL_PATTERN = /\$(?:RC|RS|RX|RB|RR)/;

function isAsciiAlphaCode(code: number): boolean {
  return (code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a);
}

// `\t`, `\n`, `\f`, `\r` and space.
function isWhitespaceCode(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x0a ||
    code === 0x09 ||
    code === 0x0c ||
    code === 0x0d
  );
}

function isAsciiAlpha(char: string): boolean {
  return isAsciiAlphaCode(char.charCodeAt(0));
}

function isWhitespace(char: string): boolean {
  return isWhitespaceCode(char.charCodeAt(0));
}

function getSuffix(value: string, pattern: string): string {
  const start = Math.max(0, value.length - pattern.length);
  for (let index = start; index < value.length; index++) {
    const suffix = value.slice(index);
    if (pattern.startsWith(suffix)) {
      return suffix;
    }
  }
  return '';
}

function indexOrEnd(chunk: string, char: string, start: number): number {
  const index = chunk.indexOf(char, start);
  return index === -1 ? chunk.length : index;
}

function skipWhitespace(chunk: string, start: number): number {
  let index = start;
  while (index < chunk.length && isWhitespaceCode(chunk.charCodeAt(index))) {
    index++;
  }
  return index;
}

/**
 * Finds the end of a run of printable ASCII chars other than `/`, `=` and `>`.
 * `consume()` appends such chars to the current tag or attribute name, and
 * lowercasing ASCII text at once gives the same result as lowercasing it char
 * by char. Every other char is left to `consume()`.
 */
function findAsciiNameEnd(chunk: string, start: number): number {
  let index = start;
  while (index < chunk.length) {
    const code = chunk.charCodeAt(index);
    if (
      code <= 0x20 ||
      code >= 0x7f ||
      code === 0x2f ||
      code === 0x3d ||
      code === 0x3e
    ) {
      break;
    }
    index++;
  }
  return index;
}

/**
 * Returns the last `count` chars of `previous + chunk.slice(start, end)`.
 */
function getTail(
  previous: string,
  chunk: string,
  start: number,
  end: number,
  count: number,
): string {
  return end - start >= count
    ? chunk.slice(end - count, end)
    : `${previous}${chunk.slice(start, end)}`.slice(-count);
}

/**
 * Serializes the router's deferred-data resolver scripts with React's Fizz
 * output without rewriting either producer's bytes.
 *
 * Why this exists:
 * - A resolver script settles the client-side Promise created for a
 *   `defer()` key. It must be sent when that individual server Promise
 *   settles; waiting for the whole React stream would unnecessarily delay
 *   hydration and interactivity behind unrelated Suspense boundaries.
 * - React and the resolver callbacks are independent stream producers. A
 *   direct `write()` can therefore land in a partial HTML tag, a hidden Fizz
 *   segment container, or between that container and its continuation
 *   instruction.
 * - React's public streaming callbacks expose shell/all-ready lifecycle
 *   events, not a safe byte-level insertion point. React chunk sizes and
 *   `progressiveChunkSize` are buffering heuristics, not HTML or Fizz
 *   boundaries.
 *
 * The coordinator deliberately recognizes the Fizz continuation containers
 * and instructions used by the supported React stream format. This is a
 * compatibility boundary: when the supported React/Fizz output protocol is
 * changed, update this recognizer and its Node, Edge, HTML, SVG, MathML, and
 * table continuation tests together. It is not intended to be a general HTML
 * rewriter.
 *
 * Shell completion only makes a resolver eligible to send. The resolver is
 * emitted after a root-level HTML boundary and, for a continuation segment,
 * after React's matching continuation instruction.
 */
export class DeferredScriptOutputCoordinator {
  private readonly pendingResolvers: string[] = [];

  private readonly openElements: OpenElement[] = [];

  private shellFinished = false;

  private expectsResolvers = true;

  private closed = false;

  private state: TokenizerState = 'data';

  private currentTagName = '';

  // Only these four attributes affect React continuation detection.
  private hasSegmentId = false;
  private hasHidden = false;
  private hasAriaHidden = false;
  private hasDisplayNone = false;

  private currentAttributeName = '';

  private currentAttributeValue = '';

  private currentAttributeHasValue = false;

  private declarationPrefix = '';

  private commentTail = '';

  private rawTextElement: string | undefined;

  private rawTextSearch = '';

  private continuationProtocolScript = false;

  private continuationProtocolTail = '';

  private hasContinuationProtocolCall = false;

  private awaitingContinuationProtocol = false;

  public constructor(private readonly emit: (chunk: string) => void) {}

  public enqueueResolver(script: string): void {
    if (this.closed) {
      return;
    }

    this.pendingResolvers.push(script);
    this.flushResolvers();
  }

  /**
   * Keep this separate from the ShellChunkStatus assignment. The caller sets
   * FINISH at the existing marker position, then calls this after the marker
   * chunk's afterMark bytes have been observed.
   */
  public markShellFinished(): void {
    if (this.closed) {
      return;
    }

    this.shellFinished = true;
    this.flushResolvers();
  }

  /**
   * Resolver scripts only come from deferred data registered before React
   * output starts. When none was registered, nothing can ever be inserted, so
   * React chunks are emitted as-is instead of being tokenized.
   */
  public markNoResolvers(): void {
    this.expectsResolvers = false;
  }

  public writeReact(chunk: string): void {
    if (this.closed || !chunk) {
      return;
    }

    if (!this.expectsResolvers) {
      this.emit(chunk);
      return;
    }

    this.flushResolvers();

    let emittedUntil = 0;
    let index = this.consumeRun(chunk, 0);
    while (index < chunk.length) {
      const wasSafe = this.isSafeBoundary();
      this.consume(chunk[index]);

      if (!wasSafe && this.isSafeBoundary() && this.pendingResolvers.length) {
        this.emit(chunk.slice(emittedUntil, index + 1));
        emittedUntil = index + 1;
        this.flushResolvers();
      }
      index = this.consumeRun(chunk, index + 1);
    }

    if (emittedUntil < chunk.length) {
      this.emit(chunk.slice(emittedUntil));
    }
  }

  public finish(): void {
    if (this.closed) {
      return;
    }

    this.flushResolvers();
    this.closed = true;

    if (this.pendingResolvers.length > 0) {
      throw new Error(
        this.expectsResolvers
          ? 'Cannot emit deferred resolver scripts because the React stream ended outside a safe HTML boundary.'
          : 'Cannot emit deferred resolver scripts that were queued after the stream was marked as having no resolvers.',
      );
    }
  }

  public abort(): void {
    this.closed = true;
    this.pendingResolvers.length = 0;
  }

  private isSafeBoundary(): boolean {
    return (
      this.shellFinished &&
      this.state === 'data' &&
      this.openElements.length === 0 &&
      !this.awaitingContinuationProtocol
    );
  }

  private flushResolvers(): void {
    // Without tokenizing there is no known safe boundary to insert at.
    if (
      !this.expectsResolvers ||
      !this.isSafeBoundary() ||
      this.pendingResolvers.length === 0
    ) {
      return;
    }

    while (this.pendingResolvers.length > 0) {
      const resolver = this.pendingResolvers.shift();
      if (resolver) {
        this.emit(resolver);
      }
    }
  }

  /**
   * Consumes the chars from `start` that cannot affect where a resolver may
   * be inserted: text, names, attribute values, and script, style or comment
   * bodies. Returns the index of the next char that has to go through
   * `consume()`, or `chunk.length`.
   *
   * Every field ends up exactly as consuming these chars one by one would
   * leave it. None of these chars leaves the current state (a complete
   * attribute only passes through other attribute states), closes an element
   * or ends a continuation, so `isSafeBoundary()` cannot change inside the run
   * and `consume()` still sees every char where it can.
   */
  private consumeRun(chunk: string, start: number): number {
    switch (this.state) {
      case 'data':
        return indexOrEnd(chunk, '<', start);
      case 'before-attribute-name':
        return this.consumeAttributes(chunk, start);
      case 'start-tag-name':
      case 'end-tag-name': {
        const end = findAsciiNameEnd(chunk, start);
        if (end > start) {
          this.currentTagName += chunk.slice(start, end).toLowerCase();
        }
        return end;
      }
      case 'attribute-name': {
        const end = findAsciiNameEnd(chunk, start);
        if (end > start) {
          this.currentAttributeName += chunk.slice(start, end).toLowerCase();
        }
        return end;
      }
      case 'attribute-value-double-quoted':
      case 'attribute-value-single-quoted': {
        const quote =
          this.state === 'attribute-value-double-quoted' ? '"' : "'";
        const end = indexOrEnd(chunk, quote, start);
        if (end > start) {
          this.currentAttributeValue += chunk.slice(start, end);
        }
        return end;
      }
      case 'raw-text': {
        // Without a partial `</tag` match, only `<` can start the end tag.
        if (this.rawTextSearch || !this.rawTextElement) {
          return start;
        }
        const end = indexOrEnd(chunk, '<', start);
        if (end > start && this.continuationProtocolScript) {
          if (
            !this.hasContinuationProtocolCall &&
            CONTINUATION_PROTOCOL_CALL_PATTERN.test(
              `${this.continuationProtocolTail}${chunk.slice(start, end)}`,
            )
          ) {
            this.hasContinuationProtocolCall = true;
          }
          this.continuationProtocolTail = getTail(
            this.continuationProtocolTail,
            chunk,
            start,
            end,
            4,
          );
        }
        return end;
      }
      case 'comment': {
        // Only a `>` can complete `-->`.
        const end = indexOrEnd(chunk, '>', start);
        if (end > start) {
          this.commentTail = getTail(this.commentTail, chunk, start, end, 3);
        }
        return end;
      }
      case 'declaration':
      case 'bogus-comment':
      case 'after-end-tag-name':
        return indexOrEnd(chunk, '>', start);
      default:
        return start;
    }
  }

  /**
   * Consumes whitespace and complete `name="value"` attributes whose name is
   * ASCII and starts with a letter. For such an attribute, `consume()` would
   * record the lowercased name and value for continuation detection, then
   * return to this state with the attribute fields reset, as they are
   * whenever this state is entered. Any other attribute, including one that
   * does not end in this chunk, is left to `consume()`.
   */
  private consumeAttributes(chunk: string, start: number): number {
    let index = skipWhitespace(chunk, start);
    while (isAsciiAlphaCode(chunk.charCodeAt(index))) {
      const nameEnd = findAsciiNameEnd(chunk, index);
      const valueEnd = chunk.startsWith('="', nameEnd)
        ? chunk.indexOf('"', nameEnd + 2)
        : -1;
      if (valueEnd === -1) {
        break;
      }
      this.recordAttribute(
        chunk.slice(index, nameEnd).toLowerCase(),
        chunk.slice(nameEnd + 2, valueEnd),
      );
      index = skipWhitespace(chunk, valueEnd + 1);
    }
    return index;
  }

  /**
   * Advances the tokenizer by one char. Every state transition happens here.
   *
   * `consumeRun()` and `consumeAttributes()` consume runs of chars that this
   * switch would only append to the current token, so they must mirror it.
   * When a state gains a transition or starts tracking a new field, update
   * them too, or resolver insertion points can silently move.
   */
  private consume(char: string): void {
    switch (this.state) {
      case 'data':
        if (char === '<') {
          this.state = 'tag-open';
        }
        return;
      case 'tag-open':
        if (char === '/') {
          this.currentTagName = '';
          this.state = 'end-tag-name';
        } else if (char === '!') {
          this.declarationPrefix = '';
          this.state = 'markup-declaration';
        } else if (char === '?') {
          this.state = 'bogus-comment';
        } else if (isAsciiAlpha(char)) {
          this.startTag(char);
          this.state = 'start-tag-name';
        } else {
          this.state = 'data';
        }
        return;
      case 'start-tag-name':
        if (isWhitespace(char)) {
          this.state = 'before-attribute-name';
        } else if (char === '/') {
          this.state = 'self-closing-start-tag';
        } else if (char === '>') {
          this.completeStartTag(false);
        } else {
          this.currentTagName += char.toLowerCase();
        }
        return;
      case 'before-attribute-name':
        if (isWhitespace(char)) {
          return;
        }
        if (char === '/') {
          this.state = 'self-closing-start-tag';
        } else if (char === '>') {
          this.completeStartTag(false);
        } else {
          this.startAttribute(char);
          this.state = 'attribute-name';
        }
        return;
      case 'attribute-name':
        if (isWhitespace(char)) {
          this.state = 'after-attribute-name';
        } else if (char === '=') {
          this.currentAttributeHasValue = true;
          this.state = 'before-attribute-value';
        } else if (char === '/') {
          this.completeAttribute();
          this.state = 'self-closing-start-tag';
        } else if (char === '>') {
          this.completeStartTag(false);
        } else {
          this.currentAttributeName += char.toLowerCase();
        }
        return;
      case 'after-attribute-name':
        if (isWhitespace(char)) {
          return;
        }
        if (char === '=') {
          this.currentAttributeHasValue = true;
          this.state = 'before-attribute-value';
        } else if (char === '/') {
          this.completeAttribute();
          this.state = 'self-closing-start-tag';
        } else if (char === '>') {
          this.completeStartTag(false);
        } else {
          this.completeAttribute();
          this.startAttribute(char);
          this.state = 'attribute-name';
        }
        return;
      case 'before-attribute-value':
        if (isWhitespace(char)) {
          return;
        }
        if (char === '"') {
          this.state = 'attribute-value-double-quoted';
        } else if (char === "'") {
          this.state = 'attribute-value-single-quoted';
        } else if (char === '>') {
          this.completeStartTag(false);
        } else {
          this.currentAttributeValue += char;
          this.state = 'attribute-value-unquoted';
        }
        return;
      case 'attribute-value-double-quoted':
        if (char === '"') {
          this.completeAttribute();
          this.state = 'before-attribute-name';
        } else {
          this.currentAttributeValue += char;
        }
        return;
      case 'attribute-value-single-quoted':
        if (char === "'") {
          this.completeAttribute();
          this.state = 'before-attribute-name';
        } else {
          this.currentAttributeValue += char;
        }
        return;
      case 'attribute-value-unquoted':
        if (isWhitespace(char)) {
          this.completeAttribute();
          this.state = 'before-attribute-name';
        } else if (char === '>') {
          this.completeStartTag(false);
        } else {
          this.currentAttributeValue += char;
        }
        return;
      case 'self-closing-start-tag':
        if (char === '>') {
          this.completeStartTag(true);
        } else if (!isWhitespace(char)) {
          this.startAttribute(char);
          this.state = 'attribute-name';
        }
        return;
      case 'end-tag-name':
        if (isWhitespace(char)) {
          this.state = 'after-end-tag-name';
        } else if (char === '>') {
          this.completeEndTag();
        } else {
          this.currentTagName += char.toLowerCase();
        }
        return;
      case 'after-end-tag-name':
        if (char === '>') {
          this.completeEndTag();
        }
        return;
      case 'markup-declaration':
        if (this.declarationPrefix.length < 2 && char === '-') {
          this.declarationPrefix += char;
          if (this.declarationPrefix === '--') {
            this.commentTail = '';
            this.state = 'comment';
          }
        } else {
          this.state = char === '>' ? 'data' : 'declaration';
        }
        return;
      case 'declaration':
        if (char === '>') {
          this.state = 'data';
        }
        return;
      case 'comment':
        this.commentTail = `${this.commentTail}${char}`.slice(-3);
        if (this.commentTail === '-->') {
          this.state = 'data';
        }
        return;
      case 'bogus-comment':
        if (char === '>') {
          this.state = 'data';
        }
        return;
      case 'raw-text':
        this.consumeRawText(char);
        return;
      case 'raw-end-tag':
        if (char === '>') {
          this.completeRawTextEndTag();
        } else if (!isWhitespace(char)) {
          this.state = 'raw-text';
          this.rawTextSearch = getSuffix(
            `${this.rawTextSearch}${char.toLowerCase()}`,
            `</${this.rawTextElement}`,
          );
        }
    }
  }

  private startTag(char: string): void {
    this.currentTagName = char.toLowerCase();
    this.currentAttributeName = '';
    this.currentAttributeValue = '';
    this.currentAttributeHasValue = false;
  }

  private startAttribute(char: string): void {
    this.currentAttributeName = char.toLowerCase();
    this.currentAttributeValue = '';
    this.currentAttributeHasValue = false;
  }

  private recordAttribute(name: string, value: string | true): void {
    switch (name) {
      case 'id':
        this.hasSegmentId =
          typeof value === 'string' && REACT_SEGMENT_ID_PATTERN.test(value);
        break;
      case 'hidden':
        this.hasHidden = true;
        break;
      case 'aria-hidden':
        this.hasAriaHidden = value === 'true';
        break;
      case 'style':
        this.hasDisplayNone = value === 'display:none';
        break;
    }
  }

  private completeAttribute(): void {
    if (!this.currentAttributeName) {
      return;
    }

    this.recordAttribute(
      this.currentAttributeName,
      this.currentAttributeHasValue ? this.currentAttributeValue : true,
    );
    this.currentAttributeName = '';
    this.currentAttributeValue = '';
    this.currentAttributeHasValue = false;
  }

  private completeStartTag(selfClosing: boolean): void {
    this.completeAttribute();
    const tagName = this.currentTagName;
    const isHiddenSegmentTable =
      tagName === 'table' && this.hasHidden && !this.hasSegmentId;
    const isTableSegmentChild =
      this.hasSegmentId &&
      TABLE_SEGMENT_CHILDREN.has(tagName) &&
      this.openElements[this.openElements.length - 1]?.isSegmentTableWrapper ===
        true;
    const isContinuationContainer =
      this.hasSegmentId &&
      ((tagName === 'div' && this.hasHidden) ||
        ((tagName === 'svg' || tagName === 'math') &&
          this.hasAriaHidden &&
          this.hasDisplayNone) ||
        (tagName === 'table' && this.hasHidden) ||
        isTableSegmentChild);
    this.continuationProtocolScript =
      tagName === 'script' && this.awaitingContinuationProtocol;
    this.continuationProtocolTail = '';
    this.hasContinuationProtocolCall = false;

    if (!selfClosing && !VOID_ELEMENTS.has(tagName)) {
      this.openElements.push({
        tagName,
        isContinuationContainer,
        isSegmentTableWrapper: isHiddenSegmentTable,
      });
    }

    this.currentTagName = '';
    this.hasSegmentId = false;
    this.hasHidden = false;
    this.hasAriaHidden = false;
    this.hasDisplayNone = false;
    this.currentAttributeName = '';
    this.currentAttributeValue = '';
    this.currentAttributeHasValue = false;

    if (!selfClosing && RAW_TEXT_ELEMENTS.has(tagName)) {
      this.rawTextElement = tagName;
      this.rawTextSearch = '';
      this.state = 'raw-text';
    } else {
      this.state = 'data';
    }
  }

  private completeEndTag(): void {
    this.closeOpenElement(this.currentTagName);
    this.currentTagName = '';
    this.state = 'data';
  }

  private consumeRawText(char: string): void {
    const rawTextElement = this.rawTextElement;
    if (!rawTextElement) {
      this.state = 'data';
      return;
    }

    if (this.continuationProtocolScript) {
      this.continuationProtocolTail =
        `${this.continuationProtocolTail}${char}`.slice(-4);
      if (/\$(?:RC|RS|RX|RB|RR)\b/.test(this.continuationProtocolTail)) {
        this.hasContinuationProtocolCall = true;
      }
    }
    // An end tag can only start at `<`, so the suffix search below would
    // keep `rawTextSearch` empty anyway.
    if (!this.rawTextSearch && char !== '<') {
      return;
    }

    const endTagPrefix = `</${rawTextElement}`;
    this.rawTextSearch = getSuffix(
      `${this.rawTextSearch}${char.toLowerCase()}`,
      endTagPrefix,
    );
    if (this.rawTextSearch === endTagPrefix) {
      this.state = 'raw-end-tag';
    }
  }

  private completeRawTextEndTag(): void {
    const rawTextElement = this.rawTextElement;
    if (rawTextElement) {
      this.closeOpenElement(rawTextElement);
    }
    if (
      rawTextElement === 'script' &&
      this.continuationProtocolScript &&
      this.hasContinuationProtocolCall
    ) {
      this.awaitingContinuationProtocol = false;
    }
    this.rawTextElement = undefined;
    this.rawTextSearch = '';
    this.continuationProtocolScript = false;
    this.continuationProtocolTail = '';
    this.hasContinuationProtocolCall = false;
    this.state = 'data';
  }

  private closeOpenElement(tagName: string): void {
    // An unmatched end tag must leave both the stack and protocol state intact.
    let closedContinuation = false;
    for (let i = this.openElements.length - 1; i >= 0; i--) {
      const element = this.openElements[i];
      closedContinuation ||= element.isContinuationContainer;
      if (element.tagName === tagName) {
        this.openElements.length = i;
        this.awaitingContinuationProtocol ||= closedContinuation;
        return;
      }
    }
  }
}
