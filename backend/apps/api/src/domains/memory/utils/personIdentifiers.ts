import { normalizeEmail, normalizePhone } from '@ci/common/normalizeIdentifier';

/**
 * Something that belongs to one person: what `ci.forgotten_identifiers` can list.
 * A display name is not one of them, because many people share a name.
 */
export interface PersonIdentifier {
  kind: 'email' | 'phone' | 'handle';
  valueNormalized: string;
}

/** Written like a number from end to end. A Signal contact without one is filed under an account id. */
const PHONE_SHAPE = /^[+()\-.\s\d]+$/;

/**
 * The addresses, numbers and accounts a person's own `properties` state, each
 * once, spelled as `ci.entity_identifiers` compares them.
 *
 * Not everybody is in that index. The mail and calendar syncs, Google Contacts,
 * Signal and Steam write a person straight to `ci.entities`, and what tells that
 * person from others is in `properties` alone. So `memory.forget` reads this next
 * to the index when it records who must not be created again, and a contact sync
 * reads the contact in its hand the same way before it creates anyone. What the
 * one records, the other finds.
 *
 * The capitalised `Emails`, `Phones` and `Faxes` a contact file leaves behind are
 * not read. They are the card as typed, office line and fax included. What
 * identifies the person among them is in `emails` and `phones` already.
 */
export function statedIdentifiers(
  properties: Readonly<Record<string, unknown>> | null | undefined,
): PersonIdentifier[] {
  const props = properties ?? {};
  const stated = new Map<string, PersonIdentifier>();

  const add = (kind: PersonIdentifier['kind'], valueNormalized: string | null) => {
    if (valueNormalized != null) {
      stated.set(`${kind}:${valueNormalized}`, { kind, valueNormalized });
    }
  };

  for (const email of [...textsOf(props.email), ...textsOf(props.emails)]) {
    add('email', normalizeEmail(email));
  }

  for (const phone of [...textsOf(props.phone), ...textsOf(props.phones)]) {
    add('phone', normalizePhone(phone));
  }

  for (const account of [...textsOf(props.signal_number), ...textsOf(props.signal_uuid)]) {
    if (PHONE_SHAPE.test(account)) {
      add('phone', normalizePhone(account));
    } else {
      add('handle', `signal:${account.toLowerCase()}`);
    }
  }

  for (const steamId of textsOf(props.steam_id)) {
    add('handle', `steam:${steamId}`);
  }

  return [...stated.values()];
}

/**
 * Whether somebody is a person the owner asked `memory.forget` to erase, going by
 * what they state and by the `${kind}:${valueNormalized}` keys that are `forgotten`.
 *
 * Any one of their addresses tells. A number does not on its own: a family shares
 * a landline and an office its switchboard. So somebody with an address goes by
 * the address, and somebody without one is the forgotten person only when every
 * number they state is theirs.
 */
export function isForgottenPerson(
  identifiers: readonly PersonIdentifier[],
  forgotten: ReadonlySet<string>,
): boolean {
  const addresses = identifiers.filter(({ kind }) => kind === 'email');
  const isListed = ({ kind, valueNormalized }: PersonIdentifier) =>
    forgotten.has(`${kind}:${valueNormalized}`);

  return addresses.length > 0
    ? addresses.some(isListed)
    : identifiers.length > 0 && identifiers.every(isListed);
}

/** A property as its texts: one value, a list of them, or a list of `{ value, type }` entries as Google Contacts files them. */
function textsOf(property: unknown): string[] {
  const entries: unknown[] = Array.isArray(property) ? property : [property];

  return entries.flatMap((entry) => {
    const value: unknown =
      entry != null && typeof entry === 'object' ? (entry as Record<string, unknown>).value : entry;

    return typeof value === 'string' && value.trim() !== '' ? [value.trim()] : [];
  });
}
