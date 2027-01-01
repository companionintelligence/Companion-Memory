import { EventIcon } from '@/components/icons';
import { gql, useFragment, type FragmentType } from '@/graphql';
import { useDateTimeFormat } from '@/hooks/useDateTimeFormat';
import { unnamedVisitPlace } from '@/pages/MemoryPage/Components/utils';

import { SearchResultRow } from './SearchResultRow';

export const EVENT_FRAGMENT = gql(`
  fragment SearchResultEventData on EventType {
    id
    title
    startTime
    # A visit titled only "Visit" shows its place name instead (unnamedVisitPlace).
    eventType
    locationName
  }
`);

interface Props {
  event: FragmentType<typeof EVENT_FRAGMENT>;
}

export function EventResult({ event }: Props) {
  const data = useFragment(EVENT_FRAGMENT, event);
  const fmt = useDateTimeFormat();

  return (
    <SearchResultRow
      icon={<EventIcon />}
      title={unnamedVisitPlace(data) ?? data.title}
      meta={fmt.dateTime(data.startTime)}
      kind="Event"
    />
  );
}
