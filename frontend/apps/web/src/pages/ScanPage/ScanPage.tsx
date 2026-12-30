import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

import {
  GlobalUID,
  canScanNativeDocument,
  fetchJson,
  getApiBaseUrl,
  scanNativeDocument,
  subscribeApiBaseUrl,
  usePageTitle,
  useDeviceLayout,
  useOptionalConnectionMode,
  isNativePlatform,
} from '@ci/common';
import { Button, cn } from '@ci/shadcn';
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  Check,
  Download,
  FileText,
  Images,
  LoaderCircle,
  Maximize2,
  Minimize2,
  RotateCw,
  ScanLine,
  ShieldCheck,
  Trash2,
} from '@ci/shadcn/icons';
import { Link } from 'react-router-dom';

import { PageContent } from '@/components/layout';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useSessionAuth } from '@/hooks/useSessionAuth';
import { pickFromUserDevice } from '@/lib/pickPhotosFromLibrary';
import { DocumentSearchStatus } from '@/pages/MemoryPage/Components/EntityDetails/DocumentSearchStatus';

import { BackupGuide } from './BackupGuide';
import { CameraView } from './CameraView';
import {
  MAX_BYTES,
  MAX_PAGES,
  categories,
  movePage,
  preparePage,
  scanName,
  validateScan,
  type Scan,
} from './scan';

const field = 'h-11 w-full min-w-0 rounded-md border border-input bg-background px-3 text-base';
const link = 'font-medium text-foreground underline underline-offset-4';
const primary = 'min-h-11 w-full gap-2';
const stageNames = ['Scan', 'Review', 'Protect'];

function useDraftUrl(page: Blob) {
  const [src, setSrc] = useState('');
  useEffect(() => {
    const url = URL.createObjectURL(page);
    setSrc(url);

    return () => URL.revokeObjectURL(url);
  }, [page]);

  return src;
}

type Edit = 'rotate' | 'earlier' | 'later' | 'remove';

function PagePreview({
  page,
  index,
  count,
  select,
  busy,
  edit,
}: {
  page: Blob;
  index: number;
  count: number;
  select: (i: number) => void;
  busy: boolean;
  edit: (action: Edit) => void;
}) {
  const src = useDraftUrl(page);
  const [zoom, setZoom] = useState(false);
  const viewport = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setZoom(false);
    viewport.current?.scrollTo?.(0, 0);
  }, [page]);

  return src ? (
    <div className="relative">
      <div
        ref={viewport}
        className="flex h-[clamp(16rem,calc(100dvh-19rem),42rem)] overflow-auto rounded-md bg-background/40"
      >
        <img
          className={zoom ? 'm-auto w-[190%] max-w-none shrink-0' : 'm-auto size-full object-contain'}
          alt="Selected page"
          src={src}
        />
      </div>
      <div role="group" aria-label="Page controls" className="flex min-h-12 items-center justify-between">
        <select
          aria-label="Select page"
          value={index}
          className="h-11 min-w-0 flex-1 rounded-md bg-transparent px-0 text-sm font-medium tabular-nums"
          disabled={busy || count === 1}
          onChange={(event) => select(Number(event.target.value))}
        >
          {Array.from({ length: count }, (_p, i) => (
            <option value={i} key={i}>
              {i + 1}/{count}
            </option>
          ))}
        </select>
        <Button
          variant="ghost"
          className="size-11 shrink-0 p-0"
          title={zoom ? 'Fit page' : 'Enlarge page'}
          aria-label={zoom ? 'Fit page' : 'Enlarge page'}
          onClick={() => {
            viewport.current?.scrollTo?.(0, 0);
            setZoom(!zoom);
          }}
        >
          {zoom ? <Minimize2 /> : <Maximize2 />}
        </Button>

        <Button
          variant="ghost"
          className="size-11 shrink-0 p-0"
          title="Move page earlier"
          aria-label="Move page earlier"
          onClick={() => edit('earlier')}
          disabled={busy || index === 0}
        >
          <ArrowLeft />
        </Button>
        <Button
          variant="ghost"
          className="size-11 shrink-0 p-0"
          title="Move page later"
          aria-label="Move page later"
          onClick={() => edit('later')}
          disabled={busy || index === count - 1}
        >
          <ArrowRight />
        </Button>
        <Button
          variant="ghost"
          className="size-11 shrink-0 p-0"
          title="Rotate page"
          aria-label="Rotate page"
          onClick={() => edit('rotate')}
          disabled={busy}
        >
          <RotateCw />
        </Button>
        <Button
          variant="ghost"
          className="size-11 shrink-0 p-0"
          title="Remove page"
          aria-label="Remove page"
          onClick={() => edit('remove')}
          disabled={busy}
        >
          <Trash2 />
        </Button>
      </div>
    </div>
  ) : null;
}

function PDFCopy({ file, filename }: { file: File; filename: string }) {
  const src = useDraftUrl(file);

  return src ? (
    <details className="space-y-2 text-sm">
      <summary className="cursor-pointer py-2 font-medium">Keep a copy on this device</summary>
      <p>
        The PDF includes the page images and recognized text. Your Downloads folder may sync to another
        service. Choose a private location. Downloading leaves your Memory library unchanged.
      </p>
      <a
        href={src}
        download={filename}
        className="inline-flex min-h-11 items-center gap-2 font-medium underline"
      >
        <Download className="size-4" aria-hidden />
        Download PDF
      </a>
    </details>
  ) : null;
}

function Setup() {
  return (
    <div
      className="relative flex min-h-44 items-center justify-center overflow-hidden rounded-xl bg-muted py-5"
      aria-hidden="true"
    >
      <div className="absolute h-36 w-28 translate-x-3 rotate-[9deg] rounded border bg-card shadow-sm" />
      <div className="relative flex h-36 w-28 -rotate-[5deg] flex-col gap-2 rounded border bg-background p-4 shadow-md">
        <FileText className="mb-1 size-6 text-primary" />
        {[84, 62, 95, 76, 54].map((width) => (
          <div key={width} className="h-1 rounded bg-muted-foreground/50" style={{ width: width + '%' }} />
        ))}
      </div>
      <ScanLine strokeWidth={0.5} className="absolute size-44 text-primary" />
    </div>
  );
}

export default function ScanPage() {
  usePageTitle('Scan documents - Companion Memory');
  const { user, refetch } = useCurrentUser();
  const connection = useOptionalConnectionMode();
  const origin = useSyncExternalStore(subscribeApiBaseUrl, getApiBaseUrl, getApiBaseUrl);
  const { ready, headers } = useSessionAuth();
  const host = new URL(origin || window.location.href, window.location.href).origin;

  return (
    <PageContent>
      {user && ready ? (
        <ScanFlow
          key={JSON.stringify([origin, user.id])}
          host={host}
          name={user.email || user.name || 'Signed-in account'}
          headers={headers}
          online={!connection || (connection.isResolved && connection.mode === 'connected')}
          verifyOwner={async () => {
            const result = await refetch();

            return !result.error && result.data?.me?.id === user.id;
          }}
          origin={origin}
        />
      ) : (
        <p role="status">Connect to your Memory account to start scanning.</p>
      )}
    </PageContent>
  );
}

interface Props {
  verifyOwner: () => Promise<boolean>;
  host: string;
  name: string;
  headers: Record<string, string>;
  online: boolean;
  origin: string;
}

export function ScanFlow({ host, name, headers, online, origin, verifyOwner }: Props) {
  const { isMobile } = useDeviceLayout();
  const [cameraOpen, setCameraOpen] = useState(false);
  const closeCamera = useCallback(() => setCameraOpen(false), []);
  const [pages, setPages] = useState<Blob[]>([]);
  const [index, setIndex] = useState(0);
  const [scan, setScan] = useState<Scan | null>(null);
  const [native, setNative] = useState(false);
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState('Document');
  const [date, setDate] = useState('');
  const [job, setJob] = useState('');
  const [problem, setProblem] = useState('');
  const [saved, setSaved] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const lock = useRef<AbortController | null>(null);
  const stage = saved ? 2 : scan ? 1 : 0;
  const current = pages[index];
  const editing = Boolean(current && !stage && !cameraOpen);
  const filename = scanName(title, category, date);
  const busy = Boolean(job);
  const target = new URL(host, window.location.href);
  const secure =
    target.protocol === 'https:' ||
    (target.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname));

  useEffect(() => {
    let active = true;
    void canScanNativeDocument().then((enabled) => {
      if (active) {
        setNative(enabled);
      }
    });

    return () => {
      active = false;
      lock.current?.abort();
    };
  }, []);

  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
    heading.current?.scrollIntoView?.({ block: 'nearest' });
  }, [stage]);

  async function run(
    message: string,
    failure: string,
    body: (signal: AbortSignal) => Promise<void>,
    deadline?: number,
  ) {
    if (lock.current) {
      return;
    }

    const controller = new AbortController();
    lock.current = controller;
    setJob(message);
    setProblem('');
    const timer = deadline
      ? window.setTimeout(() => {
          if (lock.current !== controller || controller.signal.aborted) {
            return;
          }

          controller.abort();
          lock.current = null;
          setJob('');
          setProblem(failure);
        }, deadline)
      : undefined;
    try {
      await body(controller.signal);
    } catch {
      if (!controller.signal.aborted) {
        setProblem(failure);
      }
    } finally {
      window.clearTimeout(timer);
      if (lock.current === controller) {
        lock.current = null;
        setJob('');
      }
    }
  }

  function add(camera: boolean) {
    if (camera && native && pages.length === 0) {
      void run(
        'Opening scanner…',
        'Check camera access in Settings. Try fewer pages or choose photos.',
        async (signal) => {
          const result = await scanNativeDocument();
          if (!result || signal.aborted) {
            return;
          }

          validateScan(result);
          setScan(result);
        },
      );

      return;
    }

    if (camera && isMobile === false && !isNativePlatform()) {
      setCameraOpen(true);
      setProblem('');

      return;
    }

    // Keep the system picker in the click gesture on WebKit.
    void run(
      'Choosing pages…',
      'Could not read these pages. Choose up to 12 clear images, 16 MiB each, and keep the scan below 16 MiB.',
      async (signal) => {
        const files = await pickFromUserDevice({
          accept: 'image/jpeg,image/png,image/webp,image/heic,image/heif',
          multiple: !camera,
          ...(camera ? { capture: 'environment' as const } : {}),
        });
        if (!files.length || signal.aborted) {
          return;
        }

        if (files.length + pages.length > MAX_PAGES) {
          throw new Error('limit');
        }

        const next = [...pages];
        for (const file of files) {
          if (signal.aborted) {
            return;
          }

          setJob('Preparing page ' + (next.length + 1) + '…');
          next.push(await preparePage(file));
          if (next.reduce((n, p) => n + p.size, 0) > MAX_BYTES) {
            throw new Error('size');
          }
        }

        if (signal.aborted) {
          return;
        }

        setPages(next);
        setIndex(pages.length);
      },
    );
  }

  function edit(action: Edit) {
    if (!current || lock.current) {
      return;
    }

    setProblem('');
    if (action === 'rotate') {
      void run('Rotating…', 'Could not rotate the page.', async (signal) => {
        const rotated = await preparePage(current, true);
        if (signal.aborted) {
          return;
        }

        const rotatedPages = pages.map((page, i) => (i === index ? rotated : page));
        if (rotatedPages.reduce((sum, page) => sum + page.size, 0) > MAX_BYTES) {
          throw new Error('size');
        }

        setPages(rotatedPages);
      });
    } else if (action === 'remove') {
      setPages(pages.filter((_, i) => i !== index));
      setIndex(Math.max(0, Math.min(index, pages.length - 2)));
    } else {
      const next = index + (action === 'earlier' ? -1 : 1);
      setPages(movePage(pages, index, next));
      setIndex(next);
    }
  }

  function recognize() {
    void run(
      'Loading text recognition…',
      'Text recognition could not finish. Reconnect to load the scanner, or try fewer, clearer pages. Your pages are still here.',
      async (signal) => {
        const { recognizePages } = await import('./recognize');
        const result = await recognizePages(pages, signal, (n) => {
          if (!signal.aborted) {
            setJob('Reading page ' + n + ' of ' + pages.length + '…');
          }
        });
        if (!signal.aborted) {
          setScan(result);
        }
      },
    );
  }

  function save() {
    if (!scan || !filename || !online || !secure || !confirmed || saved) {
      return;
    }

    void run(
      'Saving to Memory…',
      'Could not confirm the save. Check Content before trying again. Your scan is still here.',
      async (signal) => {
        validateScan(scan);
        // A remembered profile can be stale after a reconnect. Do not send
        // bytes until a live account check matches this draft and Hub.
        if (
          getApiBaseUrl() !== origin ||
          !(await verifyOwner()) ||
          getApiBaseUrl() !== origin ||
          signal.aborted
        ) {
          if (!signal.aborted) {
            setProblem('Your Hub or identity changed. Verify your account again before saving.');
            setConfirmed(false);
          }

          return;
        }

        const body = new FormData();
        body.append('files', scan.file, filename);
        body.append('memoryCapture', 'true');
        body.append('skipDescription', 'true');
        // A private scan must never enter the replay queue or localStorage. No
        // capturedAt here. Today's scan is not the date the document was issued.
        const result = await fetchJson<{ id: string }[]>('/api/files/upload', {
          method: 'POST',
          redirect: 'error',
          headers,
          body,
          signal,
        });
        if (
          result?.length !== 1 ||
          !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(result[0]?.id ?? '')
        ) {
          throw new Error('receipt');
        }

        if (signal.aborted) {
          return;
        }

        setSaved(GlobalUID.encode('file', result[0]!.id));
        setScan(null);
        setPages([]);
      },
      120_000,
    );
  }

  function reset() {
    setPages([]);
    setIndex(0);
    setConfirmed(false);
    setProblem('');
    setTitle('');
    setCategory('Document');
    setDate('');
    setSaved('');
    setScan(null);
  }

  return (
    <section
      aria-label="Document scanner"
      className={cn('mx-auto w-full max-w-3xl pb-12', editing ? 'space-y-3 pt-1' : 'space-y-6 px-2 pt-2')}
    >
      <header>
        <ol className={cn('flex gap-2 text-sm', !editing && 'mb-5')}>
          {stageNames.map((label, i) => (
            <li
              aria-current={stage === i ? 'step' : undefined}
              key={label}
              className={cn(
                'flex flex-1 items-center gap-1 border-t-2 pt-2',
                stage === i ? 'border-primary font-semibold' : 'text-muted-foreground',
              )}
            >
              {stage > i ? <Check className="size-4" aria-hidden /> : i + 1} {label}
            </li>
          ))}
        </ol>
        <h1
          ref={heading}
          tabIndex={-1}
          className={cn('text-2xl font-semibold tracking-tight outline-none', editing && 'sr-only')}
        >
          {['Scan a document', 'Review your PDF', 'Saved to Memory'][stage]}
        </h1>
        <p className={cn('mt-1 break-words text-sm text-muted-foreground', editing && 'sr-only')}>
          {name} · {host}
        </p>
        {!secure && (
          <p role="alert" className="mt-3 font-medium">
            This connection is not encrypted. Connect over HTTPS before sending documents.
          </p>
        )}
      </header>
      {saved ? (
        <div className="space-y-6">
          <p role="status" className="break-words rounded-md bg-muted p-4">
            <FileText className="mr-2 inline size-5" />
            Requested name · {filename}
          </p>
          <p>A matching file can keep its existing name. Check below for searchable passages.</p>
          <DocumentSearchStatus id={saved} />
          <BackupGuide headers={headers} ready={online} />
          <Button className={primary} onClick={reset}>
            <ScanLine />
            Scan another document
          </Button>
        </div>
      ) : scan ? (
        <div className="space-y-5">
          <section className="space-y-2 border-y py-4">
            <h2 className="font-medium">
              {scan.pageCount} {scan.pageCount === 1 ? 'page' : 'pages'} ·{' '}
              {(scan.file.size / 1024 / 1024).toFixed(1)} MiB
            </h2>
            <p className="text-sm">
              Text detected on {scan.recognizedPages} of {scan.pageCount} pages.{' '}
              {scan.preview
                ? 'Check names and numbers against the paper.'
                : 'Check names and numbers in Content after saving.'}
            </p>
            {scan.recognizedPages < scan.pageCount && (
              <p role="alert" className="text-sm font-medium">
                Some pages have no readable text. Retake them for search or keep them as images in the PDF.
              </p>
            )}
            {scan.preview?.map((part, i) => (
              <details key={i}>
                <summary className="cursor-pointer py-1 text-sm">Page {i + 1} · Read text sample</summary>
                <p className="whitespace-pre-wrap break-words bg-muted p-3 text-sm">
                  {part || 'No text detected.'}
                </p>
              </details>
            ))}
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => {
                setConfirmed(false);
                setScan(null);
                setProblem('');
              }}
            >
              <ArrowLeft />
              {pages.length ? 'Edit pages' : 'Discard and rescan'}
            </Button>
          </section>
          <label className="block space-y-2">
            <span className="font-medium">Document title</span>
            <input
              className={field}
              autoComplete="off"
              placeholder="Bicycle repair"
              value={title}
              maxLength={110}
              disabled={busy}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="min-w-0 space-y-2">
              Type
              <select
                className={field}
                value={category}
                disabled={busy}
                onChange={(e) => setCategory(e.target.value)}
              >
                {categories.map((c) => (
                  <option key={c}>{c}</option>
                ))}
              </select>
            </label>
            <label className="min-w-0 space-y-2">
              Document date (optional)
              <input
                className={field}
                type="date"
                value={date}
                disabled={busy}
                onChange={(e) => setDate(e.target.value)}
              />
            </label>
          </div>
          <p className="break-words text-sm text-muted-foreground">
            {filename || 'Enter a short title to name the PDF. Type and date go in the filename.'}
          </p>
          {!isNativePlatform() && typeof URL.createObjectURL === 'function' && (
            <PDFCopy file={scan.file} filename={filename || 'scan.pdf'} />
          )}
          <label className="flex items-start gap-3 text-sm leading-6">
            <input
              type="checkbox"
              checked={confirmed}
              disabled={busy}
              className="mt-1 size-5 shrink-0 accent-primary"
              onChange={(e) => setConfirmed(e.target.checked)}
            />
            <span>
              Send this PDF to my Memory account. Indexing may send document text to the embedding service
              configured on this Hub.
            </span>
          </label>
          {!online && <p role="alert">Reconnect to your Hub to save this scan.</p>}
          <Button
            className={primary}
            disabled={!confirmed || !filename || busy || !online || !secure}
            onClick={save}
          >
            Save to Memory
          </Button>
        </div>
      ) : (
        <div className="grid min-w-0 grid-cols-1 items-start gap-6 md:grid-cols-[1.15fr_1fr]">
          <div className="flex min-w-0 flex-col gap-3">
            {cameraOpen ? (
              <CameraView
                onClose={closeCamera}
                onCapture={(page) => {
                  closeCamera();
                  if (pages.reduce((n, p) => n + p.size, page.size) > MAX_BYTES) {
                    setProblem(
                      'This page would take the PDF over 16 MiB. Split the document into smaller parts.',
                    );

                    return;
                  }

                  setIndex(pages.length);
                  setPages([...pages, page]);
                }}
              />
            ) : current ? (
              <div className="rounded-xl bg-muted p-1.5 pb-0">
                <PagePreview
                  page={current}
                  index={index}
                  count={pages.length}
                  select={setIndex}
                  busy={busy}
                  edit={edit}
                />
              </div>
            ) : (
              <Setup />
            )}
            {!cameraOpen && (
              <div
                className={
                  current ? 'grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1.1fr)] gap-1.5' : 'space-y-3'
                }
              >
                <Button
                  disabled={busy || pages.length >= MAX_PAGES}
                  variant={current ? 'outline' : 'default'}
                  className={current ? 'min-h-11 gap-1 px-1' : primary}
                  onClick={() => add(true)}
                >
                  <Camera className={current ? 'max-[355px]:hidden' : ''} />
                  {current ? 'Add page' : native ? 'Scan pages' : 'Take a photo'}
                </Button>
                <Button
                  disabled={busy || pages.length >= MAX_PAGES}
                  variant="outline"
                  aria-label="Choose photos"
                  title="Choose photos"
                  className={current ? 'size-11 shrink-0 p-0' : primary}
                  onClick={() => add(false)}
                >
                  <Images />
                  {!current && 'Choose photos'}
                </Button>
                {current ? (
                  <Button className="min-h-11 gap-1 px-1" onClick={recognize} disabled={busy}>
                    Review PDF <ArrowRight className="max-[355px]:hidden" />
                  </Button>
                ) : (
                  <p className="text-center text-xs text-muted-foreground">Up to 12 pages · 16 MiB per PDF</p>
                )}
              </div>
            )}
          </div>
          <div className="space-y-4 text-sm leading-6">
            {editing ? (
              <details>
                <summary className="cursor-pointer py-2 font-medium">Page controls and scan limits</summary>
                <p>
                  Select a page by number. Use the arrows to move it earlier or later. Review PDF reads the
                  text on this device. Up to 12 pages and 16 MiB per PDF.
                </p>
              </details>
            ) : (
              <>
                <h2 className="text-lg font-semibold">Uncloud and organize</h2>
                <p>
                  Start with one receipt or warranty. Lay it flat in even light, keep every corner in the
                  frame and add pages in reading order.
                </p>
                <p>
                  {native && !pages.length
                    ? 'Your iPhone can crop and recognize pages. Selected photos use English text recognition.'
                    : 'English text recognition runs on this device. You can also choose photos you already have.'}
                </p>
              </>
            )}
            <p className="flex items-start gap-2">
              <ShieldCheck className="mt-1 size-5 shrink-0" />
              Memory receives pages only when you choose Save to Memory. Leaving this screen discards your
              draft. Check photo sync settings on your device.
            </p>
            <p>
              Before scanning sensitive records, check{' '}
              <Link className={link} to="/settings/privacy">
                where Memory sends text
              </Link>
              .
            </p>
            <Link className={link} to="/uncloud">
              Guide for paper, exports and online accounts
            </Link>
            <details className="border-t pt-3">
              <summary className="cursor-pointer font-medium">How do I back up my scans?</summary>
              <div className="pt-4">
                <BackupGuide headers={headers} ready={online} />
              </div>
            </details>
          </div>
        </div>
      )}
      {busy && (
        <div
          role="status"
          className="sticky bottom-2 flex items-center gap-2 rounded-md border bg-background p-3 shadow-sm"
        >
          <LoaderCircle className="size-4 motion-safe:animate-spin" />
          {job}
          {!scan && (
            <Button
              variant="outline"
              onClick={() => {
                lock.current?.abort();
                lock.current = null;
                setJob('');
              }}
            >
              Cancel
            </Button>
          )}
        </div>
      )}
      {problem && (
        <p className="text-sm font-medium" role="alert">
          {problem}
        </p>
      )}
    </section>
  );
}
