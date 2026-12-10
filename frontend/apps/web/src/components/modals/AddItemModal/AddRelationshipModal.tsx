import { useCallback, useState, useMemo } from 'react';

import { useMutation } from '@apollo/client/react';
import { GlobalUID } from '@ci/common';
import { Button, Calendar, IconButton, Label, Select } from '@ci/shadcn';
import { X } from '@ci/shadcn/icons';
import { useTranslation } from 'react-i18next';

import { ResponsiveDialog } from '@/components/ResponsiveDialog';
import { type SearchResultItem, SearchBox } from '@/components/SearchBox';
import { CommunicationResult } from '@/components/SearchBox/results/CommunicationResult.tsx';
import { ConceptResult } from '@/components/SearchBox/results/ConceptResult.tsx';
import { ContentResult } from '@/components/SearchBox/results/ContentResult.tsx';
import { EventResult } from '@/components/SearchBox/results/EventResult.tsx';
import { ItemResult } from '@/components/SearchBox/results/ItemResult.tsx';
import { NoteResult } from '@/components/SearchBox/results/NoteResult.tsx';
import { PersonResult } from '@/components/SearchBox/results/PersonResult.tsx';
import { PlaceResult } from '@/components/SearchBox/results/PlaceResult.tsx';
import { ThreadResult } from '@/components/SearchBox/results/ThreadResult.tsx';
import { useSearchService } from '@/components/SearchBox/useSearchService.ts';
import { gql } from '@/graphql';

const CREATE_RELATIONSHIP = gql(`
  mutation CreateRelationship($input: CreateRelationshipInput!) {
    createRelationship(input: $input) {
      success
      relationship {
        id
        fromNodeId
        fromNodeType
        toNodeId
        toNodeType
        type
        properties
        isBidirectional
        startDate
        endDate
      }
    }
  }
`);

/**
 * A picked day as `YYYY-MM-DD`, read on the local calendar. The picker hands back local midnight, and
 * `toISOString()` turned that into the day before for anyone east of UTC. The relationship stores a
 * date, so it gets the day that was picked.
 */
function calendarDay(date: Date | undefined): string | undefined {
  if (!date) {
    return undefined;
  }

  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');

  return `${date.getFullYear()}-${month}-${day}`;
}

interface Props {
  entityId: string;
  entityType: string;
  allowedRelationshipTypes: {
    communication?: string[];
    concept?: string[];
    content?: string[];
    event?: string[];
    item?: string[];
    note?: string[];
    person?: string[];
    place?: string[];
    thread?: string[];
  };
  open?: boolean;
  onClose?: (open?: boolean) => void;
}

export function AddRelationshipModal({
  entityId,
  entityType,
  allowedRelationshipTypes,
  open,
  onClose,
}: Props) {
  const { t } = useTranslation();
  const [query, setQuery] = useState<string | null>(null);
  const [selectedEntity, setSelectedEntity] = useState<SearchResultItem | null>(null);
  const [selectedRelationshipType, setSelectedRelationshipType] = useState<string | undefined>(undefined);
  const [startDate, setStartDate] = useState<Date | undefined>(undefined);
  const [endDate, setEndDate] = useState<Date | undefined>(undefined);

  const { data, loading, error } = useSearchService({
    searchQuery: query ?? '',
  });

  const results: SearchResultItem[] = useMemo(
    () =>
      data.map((item) => {
        switch (item.__typename) {
          case 'CommunicationType':
            return {
              id: item.id,
              content: <CommunicationResult communication={item} />,
            };

          case 'ConceptType':
            return {
              id: item.id,
              content: <ConceptResult concept={item} />,
            };

          case 'ContentType':
            return {
              id: item.id,
              content: <ContentResult content={item} />,
            };

          case 'EventType':
            return {
              id: item.id,
              content: <EventResult event={item} />,
            };

          case 'ItemType':
            return {
              id: item.id,
              content: <ItemResult item={item} />,
            };

          case 'NoteType':
            return {
              id: item.id,
              content: <NoteResult note={item} />,
            };

          case 'PersonType':
            return {
              id: item.id,
              content: <PersonResult person={item} />,
            };

          case 'PlaceType':
            return {
              id: item.id,
              content: <PlaceResult place={item} />,
            };

          case 'ThreadType':
            return {
              id: item.id,
              content: <ThreadResult thread={item} />,
            };

          default:
            return {
              id: item.id,
              content: null,
            };
        }
      }),
    [data],
  );

  const [createRelationship] = useMutation(CREATE_RELATIONSHIP);

  const handleCancel = () => {
    onClose?.(false);
  };

  const handleCreate = async () => {
    if (!selectedEntity || !selectedRelationshipType) {
      return;
    }

    try {
      const { type, id } = GlobalUID.decode(selectedEntity.id);
      await createRelationship({
        variables: {
          input: {
            fromNodeId: entityId,
            fromNodeType: entityType,
            toNodeId: id,
            toNodeType: type,
            type: selectedRelationshipType,
            startDate: calendarDay(startDate),
            endDate: calendarDay(endDate),
          },
        },
      });

      // Reset form and close modal on success
      setSelectedEntity(null);
      setSelectedRelationshipType(undefined);
      setStartDate(undefined);
      setEndDate(undefined);
      setQuery(null);
      onClose?.(false);
    } catch (error) {
      console.error('Failed to create relationship:', error);
    }
  };

  const handleClose = () => {
    setSelectedEntity(null);
    setSelectedRelationshipType(undefined);
    setStartDate(undefined);
    setEndDate(undefined);
    setQuery(null);
    onClose?.(false);
  };

  const handleSearch = useCallback(({ query: searchQuery }: { query: string }) => {
    setQuery(searchQuery);
  }, []);

  return (
    <ResponsiveDialog open={open} onOpenChange={handleClose}>
      <ResponsiveDialog.Content className="top-[15%] translate-y-0 sm:max-w-2xl">
        <ResponsiveDialog.Header>
          <ResponsiveDialog.Title className="text-xl mb-4">Add Relationship</ResponsiveDialog.Title>
        </ResponsiveDialog.Header>

        <ResponsiveDialog.Title>Related Entity</ResponsiveDialog.Title>
        {!selectedEntity && (
          <SearchBox
            onSearch={handleSearch}
            onResultSelect={(e) => setSelectedEntity(e)}
            onKeyDown={() => {}}
            variant="compact"
            autoSubmit
            displayResults
            loading={loading}
            error={error}
            results={results}
          />
        )}
        {selectedEntity && (
          <div className="flex items-center gap-2">
            <div className="flex-1">{selectedEntity.content}</div>
            <IconButton
              label={t('RELATIONSHIP_CLEAR_ENTITY')}
              size="sm"
              variant="ghost"
              onClick={() => {
                setSelectedEntity(null);
                setSelectedRelationshipType(undefined);
              }}
              className="text-gray-500 hover:text-red-400 hover:bg-red-50"
            >
              <X className="h-4 w-4" />
            </IconButton>
          </div>
        )}

        {selectedEntity && (
          <div className="mt-4">
            <Label htmlFor="relationship-type">Relationship Type</Label>
            <Select value={selectedRelationshipType} onValueChange={setSelectedRelationshipType}>
              <Select.Trigger id="relationship-type">
                <Select.Value placeholder="Select relationship type" />
              </Select.Trigger>
              <Select.Content>
                {(
                  allowedRelationshipTypes[
                    GlobalUID.decode(selectedEntity.id).type as keyof typeof allowedRelationshipTypes
                  ] || []
                )
                  .sort((a, b) => a.localeCompare(b))
                  .map((type) => {
                    const formattedType = type
                      .replace(/_/g, ' ')
                      .toLowerCase()
                      .replace(/^\w/, (c) => c.toUpperCase());

                    return (
                      <Select.Item key={type} value={type}>
                        {formattedType}
                      </Select.Item>
                    );
                  })}
              </Select.Content>
            </Select>
          </div>
        )}

        {selectedEntity && (
          <div className="flex gap-4 justify-between mt-4">
            <div className="flex-1">
              <Label>Start Date</Label>
              {startDate && (
                <div className="flex items-center gap-2 mb-2">
                  <span className="text-sm">{startDate.toLocaleDateString()}</span>
                  <IconButton
                    label={t('RELATIONSHIP_CLEAR_START_DATE')}
                    size="sm"
                    variant="ghost"
                    onClick={() => setStartDate(undefined)}
                    className="text-gray-500 hover:text-red-400 hover:bg-red-50 h-6 w-6 p-0"
                  >
                    <X className="h-3 w-3" />
                  </IconButton>
                </div>
              )}
              <Calendar
                mode="single"
                selected={startDate}
                defaultMonth={startDate}
                captionLayout="dropdown"
                onSelect={(date) => {
                  setStartDate(date);
                }}
              />
            </div>
            <div className="flex-1">
              <Label>End Date</Label>
              {endDate && (
                <div className="flex items-center gap-2 mb-2">
                  <span className="text-sm">{endDate.toLocaleDateString()}</span>
                  <IconButton
                    label={t('RELATIONSHIP_CLEAR_END_DATE')}
                    size="sm"
                    variant="ghost"
                    onClick={() => setEndDate(undefined)}
                    className="text-gray-500 hover:text-red-400 hover:bg-red-50 h-6 w-6 p-0"
                  >
                    <X className="h-3 w-3" />
                  </IconButton>
                </div>
              )}
              <Calendar
                mode="single"
                selected={endDate}
                defaultMonth={endDate}
                captionLayout="dropdown"
                onSelect={(date) => {
                  setEndDate(date);
                }}
              />
            </div>
          </div>
        )}

        <ResponsiveDialog.Footer className="flex gap-2 justify-end">
          <Button type="button" variant="destructive" onClick={handleCancel} disabled={loading}>
            Cancel
          </Button>
          <Button
            disabled={!selectedEntity || !selectedRelationshipType}
            onClick={handleCreate}
            className="bg-green-600 hover:bg-green-700"
          >
            Add
          </Button>
        </ResponsiveDialog.Footer>
      </ResponsiveDialog.Content>
    </ResponsiveDialog>
  );
}
