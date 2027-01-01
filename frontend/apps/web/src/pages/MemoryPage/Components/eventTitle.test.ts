import { describe, expect, it } from 'vitest';

import { eventDisplayTitle, unnamedVisitPlace } from './utils';

const PLACE = 'Rua Garrett 120, 1200-273 Lisboa, Portugal';

describe('unnamedVisitPlace', () => {
  it('is the place name of a visit titled only "Visit"', () => {
    expect(unnamedVisitPlace({ title: 'Visit', eventType: 'visit', locationName: PLACE })).toBe(PLACE);
  });

  it('is null until the visit has a place name', () => {
    expect(unnamedVisitPlace({ title: 'Visit', eventType: 'visit', locationName: null })).toBeNull();
    expect(unnamedVisitPlace({ title: 'Visit', eventType: 'visit', locationName: '  ' })).toBeNull();
  });

  it('leaves a visit Google named, or labelled home or work, with its own title', () => {
    expect(unnamedVisitPlace({ title: 'Café Lisboa', eventType: 'visit', locationName: PLACE })).toBeNull();
    expect(unnamedVisitPlace({ title: 'Home', eventType: 'visit', locationName: 'Home' })).toBeNull();
  });

  it('leaves any other event titled "Visit" alone', () => {
    expect(unnamedVisitPlace({ title: 'Visit', eventType: 'meeting', locationName: 'Dentist' })).toBeNull();
    expect(unnamedVisitPlace({ title: 'Visit', eventType: null, locationName: 'Dentist' })).toBeNull();
    expect(unnamedVisitPlace({ title: 'Trip', eventType: 'journey', locationName: 'Sintra' })).toBeNull();
  });
});

describe('eventDisplayTitle for a Timeline visit', () => {
  it('shows the place name in place of "Visit"', () => {
    expect(eventDisplayTitle({ title: 'Visit', eventType: 'visit', locationName: PLACE })).toBe(PLACE);
  });

  it('keeps "Visit" while the place has no name', () => {
    expect(eventDisplayTitle({ title: 'Visit', eventType: 'visit' })).toBe('Visit');
  });

  it('is unchanged for a call that does not say the event type', () => {
    expect(eventDisplayTitle({ title: 'Visit', locationName: PLACE })).toBe('Visit');
  });
});
