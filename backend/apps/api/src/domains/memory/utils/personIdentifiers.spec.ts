import { isForgottenPerson, statedIdentifiers } from './personIdentifiers';

/* Every name, address and number here is invented. The shapes are the ones the syncs write. */

describe('statedIdentifiers', () => {
  it('reads the address a mail or calendar sync files, spelled as the index compares it', () => {
    expect(statedIdentifiers({ email: 'Ada@Quill.Example', contact_type: 'email' })).toEqual([
      { kind: 'email', valueNormalized: 'ada@quill.example' },
    ]);
    expect(statedIdentifiers({ email: 'Ada Quill <ada@quill.example>' })).toEqual([
      { kind: 'email', valueNormalized: 'ada@quill.example' },
    ]);
  });

  it('reads every address and number of a Google contact, each once', () => {
    expect(
      statedIdentifiers({
        email: 'ada@quill.example',
        phone: '+1 (202) 555-0142',
        emails: [
          { value: 'ada@quill.example', type: 'home' },
          { value: 'ada@work.example', type: 'work' },
          { type: 'other' },
        ],
        phones: [{ value: '202.555.0142', type: 'mobile' }, { value: '+1 202 555 0143' }],
      }),
    ).toEqual([
      { kind: 'email', valueNormalized: 'ada@quill.example' },
      { kind: 'email', valueNormalized: 'ada@work.example' },
      { kind: 'phone', valueNormalized: '2025550142' },
      { kind: 'phone', valueNormalized: '2025550143' },
    ]);
  });

  it('reads the plain lists an import or the person form files', () => {
    expect(statedIdentifiers({ emails: ['ada@quill.example'], phones: ['2025550142'] })).toEqual([
      { kind: 'email', valueNormalized: 'ada@quill.example' },
      { kind: 'phone', valueNormalized: '2025550142' },
    ]);
  });

  it('reads a Signal contact by number, and by account when there is no number', () => {
    const account = '9B2C7F10-0000-4000-8000-0000000000AA';

    expect(statedIdentifiers({ signal_number: '+12025550142', signal_uuid: account })).toEqual([
      { kind: 'phone', valueNormalized: '2025550142' },
      { kind: 'handle', valueNormalized: `signal:${account.toLowerCase()}` },
    ]);
    // Ten digits of an account id are nobody's number.
    expect(statedIdentifiers({ signal_number: account })).toEqual([
      { kind: 'handle', valueNormalized: `signal:${account.toLowerCase()}` },
    ]);
  });

  it('reads a Steam friend by account', () => {
    expect(statedIdentifiers({ steam_id: '76561190000000001', external_id: '76561190000000001' })).toEqual([
      { kind: 'handle', valueNormalized: 'steam:76561190000000001' },
    ]);
  });

  it('leaves out what identifies nobody: names, a number with an extension, the card as typed', () => {
    expect(
      statedIdentifiers({
        names: ['Ada Quill'],
        first_name: 'Ada',
        phone: '(202) 555-0100;229',
        Emails: ['office@quill.example'],
        Phones: ['(202) 555-0100'],
        Faxes: ['(202) 555-0101'],
      }),
    ).toEqual([]);
  });

  it('answers nothing for a row that states nothing', () => {
    expect(statedIdentifiers(null)).toEqual([]);
    expect(statedIdentifiers(undefined)).toEqual([]);
    expect(statedIdentifiers({ email: null, phone: '', emails: [], phones: [null, 7] })).toEqual([]);
  });
});

describe('isForgottenPerson', () => {
  const email = 'ada@quill.example';
  const mobile = '2025550142';
  const landline = '2025550100';
  const forgotten = new Set([`email:${email}`, `phone:${mobile}`, `phone:${landline}`]);
  const isForgotten = (properties: Record<string, unknown>) =>
    isForgottenPerson(statedIdentifiers(properties), forgotten);

  it('knows them by any one of their addresses', () => {
    expect(isForgotten({ email })).toBe(true);
    expect(isForgotten({ emails: ['ada@new.example', email], phone: '2025550199' })).toBe(true);
  });

  it('knows them by number only when every number is theirs', () => {
    expect(isForgotten({ phone: mobile })).toBe(true);
    expect(isForgotten({ phones: [mobile, landline] })).toBe(true);
    expect(isForgotten({ phones: ['2025550199', landline] })).toBe(false);
  });

  it('does not take somebody with another address for them because of a shared number', () => {
    expect(isForgotten({ email: 'carol@quill.example', phone: landline })).toBe(false);
  });

  it('does not take somebody for them who states nothing', () => {
    expect(isForgotten({ names: ['Ada Quill'] })).toBe(false);
  });
});
