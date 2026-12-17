import { useState } from 'react';

import { useQuery } from '@apollo/client/react';
import { Button, Sheet } from '@ci/shadcn';

import { EntityDrawerHostProvider } from '@/pages/MemoryPage/Components/EntityDetails/drawerHost';
import {
  GET_DRAWER_NODE,
  genericEntityGlobalId,
  isDetailNode,
} from '@/pages/MemoryPage/Components/EntityDetails/drawerNode';
import { EntityDetails } from '@/pages/MemoryPage/Components/EntityDetails/EntityDetails';
import type { MemoryEntity } from '@/pages/MemoryPage/useEntityService';

interface Props {
  kind: string;
  id: string;
  onClose: (opened: boolean) => void;
}

/** Resolve a fresh, owner-scoped original only when requested. A recalled snippet isn't the original. */
export default function AnswerSourceDrawer({ kind, id, onClose }: Props) {
  const [related, setRelated] = useState<MemoryEntity | null>(null);
  const globalId = genericEntityGlobalId({ __typename: 'GenericEntity', entityType: kind, id });
  const { data, loading, error, refetch } = useQuery(GET_DRAWER_NODE, {
    variables: { id: globalId ?? '' },
    skip: !globalId,
    fetchPolicy: 'no-cache',
    context: { queryDeduplication: false },
  });
  const node = data?.node;

  if (loading || error || !node || node.id !== globalId || !isDetailNode(node)) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <span role="status">
          {loading ? 'Opening the saved record…' : 'This record could not be opened.'}
        </span>
        <Button type="button" variant="ghost" size="sm" onClick={() => onClose(false)}>
          {loading ? 'Cancel' : 'Close'}
        </Button>
      </div>
    );
  }

  return (
    <EntityDrawerHostProvider
      value={{
        setActiveEntity: (entity) => (entity ? setRelated(entity) : onClose(true)),
        refetch: () => void refetch(),
      }}
    >
      <Sheet
        open
        onOpenChange={(open) => {
          if (!open) {
            onClose(true);
          }
        }}
      >
        <EntityDetails entity={related ?? node} readOnly />
      </Sheet>
    </EntityDrawerHostProvider>
  );
}
