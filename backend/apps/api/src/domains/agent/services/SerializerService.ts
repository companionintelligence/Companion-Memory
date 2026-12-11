import { Injectable } from '@nestjs/common';

import { htmlToText } from '@ci/common/htmlToText';
import { type BrowserActivity } from '@ci/domains/browser-activity';
import { type Thread } from '@ci/domains/conversations';
import { type ResolvedEntity } from '@ci/domains/entity-resolution';
import { type SignedFile } from '@ci/domains/files';
import { type Answer } from '@ci/domains/intelligence';
import {
  type Communication,
  type Concept,
  type Content,
  type Event,
  type Item,
  type Person,
  type Place,
} from '@ci/domains/memory';
import { type Note } from '@ci/domains/notes';
import { type Task } from '@ci/domains/planning';

import { type RecallObjectRef } from '../types';

/**
 * Serialises resolved domain entities into compact, human-readable lines for
 * LLM context injection.  Keeping token counts low is the primary goal.
 *
 * Format convention: "[label] Name — detail"
 *
 * This service is exported from AgentModule so it can be consumed by the
 * MCP domain without duplicating serialisation logic.
 */

// ---------------------------------------------------------------------------
// Module-level helpers (pure, no side-effects)
// ---------------------------------------------------------------------------

function str(val: unknown): string {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : '';
}

/** Join non-empty parts with ' — ', discarding blanks. */
function join(label: string, ...details: (string | null | undefined)[]): string {
  const tail = details
    .map((d) => (typeof d === 'string' ? d.trim() : ''))
    .filter((d) => d.length > 0)
    .join(', ');

  return tail ? `${label} — ${tail}` : label;
}

/**
 * The first `max` UTF-16 units of `text` ('' for none), never ending on half
 * of a surrogate pair. A bare `slice` through an emoji leaves a lone high
 * surrogate. JSON.stringify writes it as `\ud83d` and Postgres refuses that in
 * a jsonb column. These lines are stored as a chat answer's sources
 * (`messages.grounding`), so the write that saves the reply would fail.
 */
function clip(text: string | null | undefined, max: number): string {
  if (!text) {
    return '';
  }

  const cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);

  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/** Editor HTML as one line of text, a space where one block ends and the next begins. */
function htmlLine(html: string | null | undefined): string {
  return htmlToText(html).replace(/\s+/g, ' ').trim();
}

/**
 * A record's own moment as ISO-8601, or null.
 *
 * Deliberately tolerant of the value being a string already: several of these
 * columns are `timestamptz` read back through a raw query rather than the
 * repository, and an unparseable one should cost the timestamp, not the whole
 * citation.
 */
function isoTime(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }

  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = new Date(value);

    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }

  return null;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

@Injectable()
export class SerializerService {
  /**
   * Dispatch a resolved entity to the appropriate serializer.
   * Returns null for types that have no serialisation (e.g. 'action').
   */
  serialize(resolved: ResolvedEntity): string | null {
    switch (resolved.type) {
      case 'person':
        return this.serializePerson(resolved.entity);
      case 'concept':
        return this.serializeConcept(resolved.entity);
      case 'event':
        return this.serializeEvent(resolved.entity);
      case 'place':
        return this.serializePlace(resolved.entity);
      case 'item':
        return this.serializeItem(resolved.entity);
      case 'content':
        return this.serializeContent(resolved.entity);
      case 'communication':
        return this.serializeCommunication(resolved.entity);
      case 'note':
        return this.serializeNote(resolved.entity);
      case 'browser-activity':
        return this.serializeBrowserActivity(resolved.entity);
      case 'file':
        return this.serializeFile(resolved.entity);
      case 'answer':
        return this.serializeAnswer(resolved.entity);
      case 'task':
        return this.serializeTask(resolved.entity);
      case 'thread':
        return this.serializeThread(resolved.entity);
      default:
        return null;
    }
  }

  /**
   * The same entity as a citable POINTER, alongside the line {@link serialize}
   * renders from it.
   *
   * Two methods rather than one returning both, because `serialize` is a public
   * contract of AgentModule (the MCP domain calls it) and its return type is
   * load-bearing for the prompt blocks built out of it. The reference is
   * additive: callers that only want prose keep the method they have.
   *
   * `type` and `id` are passed through from {@link ResolvedEntity} untouched, so
   * the pair is exactly what `EntityResolutionService.resolve` accepts — which is
   * what makes a stored citation resolvable back to a real row rather than a
   * label somebody has to go looking for.
   */
  reference(resolved: ResolvedEntity): RecallObjectRef {
    return { type: resolved.type, id: resolved.id, at: this.timeOf(resolved) };
  }

  /**
   * When the record HAPPENED, not when it was imported.
   *
   * `createdAt` is the fallback rather than the rule: for a message or an event
   * it is the moment the importer wrote the row, which on a bulk Takeout load is
   * the same afternoon for a decade of history and tells the reader nothing. The
   * types with no moment of their own — a person, a place, a concept — get null
   * rather than a misleading import stamp.
   */
  private timeOf(resolved: ResolvedEntity): string | null {
    switch (resolved.type) {
      case 'communication':
      case 'browser-activity':
        return isoTime(resolved.entity.time);
      case 'event':
        return isoTime(resolved.entity.startTime);
      case 'item':
        return isoTime(resolved.entity.acquiredAt);
      case 'answer':
        return isoTime(resolved.entity.answeredAt);
      case 'receipt':
        return isoTime(resolved.entity.purchasedAt);
      case 'content':
      case 'note':
      case 'file':
      case 'thread':
        return isoTime(resolved.entity.createdAt);
      case 'task':
        // Due date is the instant that makes a task actionable; a task with no
        // due date still needs a citation time, so fall back to creation.
        return isoTime(resolved.entity.dueAt ?? resolved.entity.createdAt);
      case 'file-chunk':
        return isoTime(resolved.entity.file?.createdAt);
      default:
        return null;
    }
  }

  // ---- per-type private methods -------------------------------------------

  private serializePerson(entity: Person) {
    const label = entity.name ?? 'Unknown person';
    const parts: string[] = [];
    const props = entity.properties ?? {};
    const occupation = str(props['occupation']);
    const age = props['age'] != null ? `age ${props['age']}` : '';
    if (occupation) {
      parts.push(occupation);
    }

    if (age) {
      parts.push(age);
    }

    const detail = parts.length > 0 ? parts.join(', ') : clip(entity.description, 120);

    return join(label, detail);
  }

  private serializeConcept(entity: Concept) {
    const props = entity.properties ?? {};
    const type = str(props['type']) || str(props['subtype']);
    const label = type ? `${entity.name ?? 'Unknown concept'} (${type})` : (entity.name ?? 'Unknown concept');

    return join(label, clip(entity.description, 120));
  }

  private serializeEvent(entity: Event) {
    const date =
      entity.startTime instanceof Date
        ? entity.startTime.toISOString()
        : entity.startTime
          ? String(entity.startTime)
          : '';
    const label = date ? `${entity.title ?? 'Event'} [${date}]` : (entity.title ?? 'Event');

    return join(label, clip(entity.description, 120));
  }

  private serializePlace(entity: Place) {
    const props = entity.properties ?? {};
    const address = str(props['address']);

    return join(entity.name ?? 'Unknown place', clip(entity.description, 100), address);
  }

  private serializeItem(entity: Item) {
    const condition = entity.condition ? str(entity.condition) : '';
    const parts = [clip(entity.description, 80), condition ? `condition: ${condition}` : ''].filter(
      Boolean,
    );

    return join(`[Item] ${entity.name ?? 'Unknown item'}`, ...parts);
  }

  private serializeContent(entity: Content) {
    // A note folded into a Content node (NoteContentFoldService) keeps the
    // note's editor HTML as its text, so it gets the note's treatment.
    const text = entity.type === 'note' ? htmlLine(entity.text) : entity.text;

    return join(`[Content] ${entity.title ?? 'Untitled'}`, clip(text, 120));
  }

  /**
   * `inbound`/`outbound` is transport jargon, and a model reading it as EVIDENCE
   * has no reason to map it onto "somebody else was speaking". Measured on the
   * reference corpus: eight of thirteen inferred profile answers quoted INBOUND
   * lines back as the owner's own words — "I am definitely a cat person" off
   * three other people's messages, "I always wanted a tree house" off someone
   * else's childhood — with the direction label sitting right there in the
   * rationale each time. So the line says who spoke in plain words.
   */
  private serializeCommunication(entity: Communication) {
    const date = new Date(entity.time).toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
    const snippet = clip(entity.summary ?? entity.content, 200);
    const speaker =
      entity.direction === 'outbound'
        ? 'I wrote'
        : entity.direction === 'inbound'
          ? 'someone else wrote to me'
          : entity.direction;

    return `[${speaker}, ${date}] "${snippet}"`;
  }

  private serializeNote(entity: Note) {
    // A note is stored as the editor's HTML. Cut as it was, the line showed
    // `<p>nav-Link test</p><p>See <a data-entity-uid="…"` in the chat's sources
    // box and its exports, and handed the model the markup. Its text, with a
    // space where one block ends and the next begins, is what the line is for.
    return join(`[Note] ${entity.title ?? 'Untitled'}`, clip(htmlLine(entity.content), 120));
  }

  private serializeTask(entity: Task) {
    // Status leads because a recalled task is almost always being checked for
    // whether it is still outstanding.
    return join(`[Task:${entity.status}] ${entity.title}`, clip(entity.description, 120));
  }

  private serializeBrowserActivity(entity: BrowserActivity) {
    const label = entity.title ? `[Browser] ${entity.title}` : `[Browser] ${clip(entity.url, 80)}`;
    const detail = entity.title && entity.url !== entity.title ? clip(entity.url, 80) : '';

    return join(label, detail);
  }

  private serializeFile(entity: SignedFile) {
    const name = entity.title ?? entity.filename ?? 'Unknown file';
    const meta = entity.contentType ? `(${entity.contentType})` : '';

    return join(`[File] ${name}`, meta, clip(entity.description, 80));
  }

  private serializeAnswer(entity: Answer) {
    return `[Answer] "${clip(entity.answer, 200)}"`;
  }

  private serializeThread(entity: Thread) {
    return join(`[Thread] ${entity.name ?? 'Untitled'}`, clip(entity.description, 120));
  }
}
