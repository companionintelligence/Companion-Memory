import { type MouseEvent, type ReactNode, useMemo } from 'react';

import { NoteIcon } from '@/components/icons';
import { gql, useFragment, type FragmentType } from '@/graphql';

import { htmlPreviewText } from '../../Components/htmlPreviewText';

import { EntityRow } from './EntityRow';

export const NOTE_FRAGMENT = gql(`
  fragment TableNoteRowData on NoteType {
    id
    title
    content
  }
`);

interface Props {
  note: FragmentType<typeof NOTE_FRAGMENT>;
  time?: ReactNode;
  onClick?: (e: MouseEvent<HTMLDivElement>) => void;
}

export function NoteRow({ note, time, onClick }: Props) {
  const data = useFragment(NOTE_FRAGMENT, note);
  // Parsing a long note is the costliest part of a row, so it runs again only when the note changes.
  const preview = useMemo(() => (data.content ? htmlPreviewText(data.content) : null), [data.content]);

  return (
    <EntityRow
      icon={<NoteIcon />}
      title={data.title || 'Untitled note'}
      subtitle={preview}
      time={time}
      onClick={onClick}
    />
  );
}
