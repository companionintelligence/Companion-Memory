import { kinds, type Twin } from './twin';

const labels = { book: 'Book', chair: 'Chair', table: 'Table' };
const dimensions = (v: number[]) => v.join(' × ') + ' m';
const point = (v: number[]) => v.join(', ') + ' m';
const support = { table: 'on the table', floor: 'on the floor', unknown: 'unknown' };

export function TwinHeading({ value }: { value: Twin }) {
  const { observed } = value;

  return (
    <>
      <bdi>{observed.roomName}</bdi>
      <span className="twin-source">
        {observed.simulated === true
          ? 'Simulation'
          : observed.simulated === null
            ? 'Source type unknown'
            : 'Recorded walk'}
        {' · '}
        <time dateTime={observed.observedAt}>{new Date(observed.observedAt).toLocaleString()}</time>
      </span>
    </>
  );
}

function change(before: number[], after: number[]) {
  const distance = Math.hypot(...after.map((n, i) => n - before[i]));
  if (!distance) {
    return 'Same position';
  }

  if (distance < 0.001) {
    return 'Less than 0.001 m away';
  }

  return Number(distance.toFixed(3)) + ' m away';
}

export function TwinReview({ value, previous }: { value: Twin; previous?: Twin }) {
  const { observed, inferred, proposed } = value;

  return (
    <div className="twin-review">
      <p>Positions use local X, Y, Z in metres. Y is height.</p>
      <div className="twin-layer observed">
        <h3>Observed</h3>
        <p>
          {observed.simulated
            ? 'These points belong to a simulation.'
            : 'The walk recorded these points and their uncertainty.'}
        </p>
        <dl>
          {kinds.map((kind) => {
            const item = observed.objects[kind];

            return (
              <div key={kind}>
                <dt>{labels[kind]}</dt>
                <dd>
                  {point(item.positionM)} · ±{item.accuracyM} m
                </dd>
              </div>
            );
          })}
        </dl>
      </div>
      <div className="twin-layer inferred">
        <h3>Inferred</h3>
        <p>
          Estimated floor Y is {inferred.floorY} m. Book support is {support[inferred.bookSupport]}.
        </p>
        <p>Scan assumes these box sizes for width, height and depth. Actual sizes may differ.</p>
        <dl>
          {kinds.map((kind) => (
            <div key={kind}>
              <dt>{labels[kind]}</dt>
              <dd>{dimensions(inferred.sizesM[kind])}</dd>
            </div>
          ))}
        </dl>
      </div>
      <div className="twin-layer proposed">
        <h3>Proposed</h3>
        <p>
          The book would sit {support[proposed.bookSupport]}. Each distance below is from the recorded point.
          No move has been verified.
        </p>
        <dl>
          {kinds.map((kind) => {
            const at = proposed.positionsM[kind];
            const prior = previous?.proposed.positionsM[kind];

            return (
              <div key={kind}>
                <dt>{labels[kind]}</dt>
                <dd>
                  {point(at)}
                  <span>{change(observed.objects[kind].positionM, at)}</span>
                  {prior && prior.some((n, i) => n !== at[i]) && (
                    <span>Previously proposed at {point(prior)}</span>
                  )}
                </dd>
              </div>
            );
          })}
        </dl>
        {previous && previous.proposed.bookSupport !== proposed.bookSupport && (
          <p>Previous proposal placed the book {support[previous.proposed.bookSupport]}.</p>
        )}
      </div>
    </div>
  );
}
