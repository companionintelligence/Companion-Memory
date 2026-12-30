import { useMutation } from '@apollo/client/react';

import { FILE_FRAGMENT } from '@/components/entities/grid/FileGridItem';
import { resolveFileTileUrl, resolveMediaUrl } from '@/components/entities/resolveMediaUrl';
import { gql, useFragment } from '@/graphql';
import { useDateTimeFormat } from '@/hooks/useDateTimeFormat';

import type { MemoryEntityOf } from '../../useEntityService';

import { DocumentFileActions, formatBytes } from './DocumentFileActions';
import { DocumentSearchStatus } from './DocumentSearchStatus';
import { EntityDetailScaffold, EntityMedia, resolveStaticUrl } from './EntityDetailScaffold';

// `updateFile` decodes the GlobalUID server-side, so pass the encoded id.
const UPDATE_FILE = gql(`
  mutation UpdateFileDetail($input: UpdateFileInput!) {
    updateFile(input: $input) {
      id
      title
      description
    }
  }
`);

interface Props {
  entity: MemoryEntityOf<'FileType'>;
}

export function FileDetails({ entity }: Props) {
  const data = useFragment(FILE_FRAGMENT, entity);
  const [updateFile] = useMutation(UPDATE_FILE);
  const fmt = useDateTimeFormat();

  const isVideo = data.contentType?.startsWith('video/') ?? false;
  // Video plays the server's browser-playable rendition when one exists (the
  // H.264 PLAYBACK variant, for HEVC and the like), else the original; images
  // prefer preview then source (same fallback as gallery tiles so Capture
  // screenshots show before preview gen).
  const playbackSrc = isVideo ? resolveMediaUrl(data.playbackUrl) : null;
  const mediaSrc = isVideo
    ? (playbackSrc ?? resolveMediaUrl(data.sourceUrl))
    : resolveFileTileUrl({
        contentType: data.contentType,
        previewUrl: data.previewUrl,
        sourceUrl: data.sourceUrl,
      });
  const downloadUrl = resolveStaticUrl(data.sourceUrl);

  return (
    <EntityDetailScaffold
      entity={entity}
      title={data.title || data.filename || 'File'}
      subtitle="File"
      taggable
      media={
        <EntityMedia
          src={mediaSrc}
          previewSrc={isVideo ? resolveStaticUrl(data.previewUrl) : null}
          contentType={playbackSrc ? (data.playbackContentType ?? data.contentType) : data.contentType}
          alt={data.filename ?? ''}
          fallbackHref={isVideo ? downloadUrl : null}
        />
      }
      editFields={[
        { key: 'title', label: 'Title', value: data.title ?? '' },
        { key: 'description', label: 'Description', value: data.description ?? '', multiline: true },
      ]}
      onSave={async (values) => {
        await updateFile({
          variables: { input: { id: entity.id, title: values.title, description: values.description } },
        });
      }}
      metaItems={[
        { label: 'Filename', value: data.filename },
        { label: 'Content type', value: data.contentType },
        { label: 'Size', value: formatBytes(data.size) },
        // `createdAt` is when Memory stored the row — the import — not when the
        // file was made, so it must not read "Created": a 2019 photo imported
        // today would say today. The file's own modified time is not on FileType
        // (`ci.files.external_updated_at` is neither exposed nor filled for zip
        // imports), so there is no "File modified" row to pair with this one yet.
        { label: 'Imported', value: data.createdAt ? fmt.dateTime(data.createdAt) : null },
      ]}
      rawData={data}
    >
      {downloadUrl && <DocumentFileActions href={downloadUrl} filename={data.filename} download />}
      {!/^(image|video|audio)\//i.test(data.contentType) && (
        <DocumentSearchStatus key={entity.id} id={entity.id} />
      )}
    </EntityDetailScaffold>
  );
}
