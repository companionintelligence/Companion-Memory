import type { Ref } from 'react';

import { isTauriPlatform } from '@ci/common';
import { Button, Card } from '@ci/shadcn';

/** Big enough for a thumb, and with an edge that also shows on the dark theme's card. */
const LINK = 'min-h-11 border-primary/40 dark:border-primary/40';

interface Props {
  /** Read out as soon as it appears. For a message that was just sent, not for one in a chat that is opened again. */
  announce?: boolean;
  ref?: Ref<HTMLDivElement>;
}

/**
 * Where to get help, under a message that says that the person may kill or hurt themselves (`mentionsSelfHarm`).
 *
 * The app shows it, not the model: straight away, whatever the answer says and also when none comes. That it was
 * shown, or a link in it was used, is not stored, logged or sent.
 */
export function CrisisHelp({ announce = false, ref }: Props) {
  return (
    <Card
      ref={ref}
      role={announce ? 'alert' : undefined}
      className="w-full max-w-2xl gap-2 border-primary/40 px-4 py-4"
    >
      <h2 className="text-base leading-snug">
        If you are thinking about suicide or hurting yourself, you can talk to someone now.
      </h2>
      <p className="text-sm">
        In the US and Canada, call or text 988, any time, free. If someone is in danger right now, call 911.
        Anywhere else, find a helpline at findahelpline.com.
      </p>
      <div className="mt-1 flex flex-wrap gap-2">
        {/* Not in the desktop app: a computer rarely has anything to call with, and on Linux a link like this one
            replaces the whole app with an error page. The numbers are in the text. */}
        {!isTauriPlatform() && (
          <>
            <Button asChild className={LINK}>
              <a href="tel:988">Call 988</a>
            </Button>
            <Button asChild variant="outline" className={LINK}>
              <a href="sms:988">Text 988</a>
            </Button>
          </>
        )}
        <Button asChild variant="outline" className={LINK}>
          <a href="https://findahelpline.com" target="_blank" rel="noopener noreferrer">
            findahelpline.com
          </a>
        </Button>
      </div>
    </Card>
  );
}
