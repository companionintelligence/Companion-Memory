import { cn } from '@ci/shadcn';

import { Markdown } from '@/components/Markdown';
import { useDateTimeFormat } from '@/hooks/useDateTimeFormat';

interface Props {
  content: string;
  createdAt?: string;
}

export function UserMessage({ content, createdAt }: Props) {
  const fmt = useDateTimeFormat();

  return (
    <div
      className={cn(
        'relative min-w-0 max-w-[94%] self-end rounded-xl rounded-br-sm bg-primary px-3 py-2.5 text-primary-foreground shadow-xs',
        // Dark --primary is a bright mint, too strong for a whole message: use the green of the primary buttons.
        'dark:bg-phthalo dark:text-ci-button-foreground',
        'device:max-w-[40%] device:rounded-lg device:rounded-br-none device:px-4 device:py-3',
      )}
    >
      <div className="prose prose-current max-w-none">
        <Markdown>{content}</Markdown>
      </div>
      {createdAt && <div className="pt-1 text-xs text-right">{fmt.dateTime(createdAt)}</div>}
    </div>
  );
}
