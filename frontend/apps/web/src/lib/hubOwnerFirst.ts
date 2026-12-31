/** Why a Memory on a Hub has no account yet and this person may not make the first one (the server's `FirstAccountRefusal`). */
export type FirstAccountRefusal = 'hub_owner_first' | 'hub_role_unknown';

export const HUB_OWNER_FIRST_COPY: Record<FirstAccountRefusal, { title: string; body: string }> = {
  hub_owner_first: {
    title: 'Ask the owner to open Memory first',
    body:
      'Nobody has set up this Memory yet. The first person in becomes its administrator, so it has to be ' +
      "the Hub's owner or an administrator. Once they have opened Memory from the Hub, come back and you " +
      'can join as usual.',
  },
  hub_role_unknown: {
    title: 'Update the Hub first',
    body:
      'Nobody has set up this Memory yet, and this Hub is too old to tell Memory who its owner is. Update the ' +
      'Hub, then open Memory again.',
  },
};

export function isFirstAccountRefusal(code: string | null | undefined): code is FirstAccountRefusal {
  return code === 'hub_owner_first' || code === 'hub_role_unknown';
}
