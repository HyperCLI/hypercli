/**
 * The pinned view with the `p0_generation` monotonicity fence (N4): a
 * holder refuses a served LOWER generation than persisted; the view grows
 * only through signed admissions and never shrinks (revocation is a
 * wrap-set event, never a trust-removal event).
 */

export class GenerationRegressionError extends Error {}

export interface PinnedView {
  members: Set<string>;
  p0_kid?: string;
  p0_generation: number;
}

export function newView(): PinnedView {
  return { members: new Set(), p0_generation: 0 };
}

/** N4: a served lower generation is refused. */
export function observeP0(view: PinnedView, generation: number, kid?: string): void {
  if (generation < view.p0_generation) throw new GenerationRegressionError();
  if (generation > view.p0_generation) {
    view.p0_generation = generation;
    view.p0_kid = kid;
  } else if (kid !== undefined) {
    view.p0_kid = kid;
  }
}

export function addMember(view: PinnedView, kid: string): void {
  view.members.add(kid);
}

export function accepts(view: PinnedView, kid: string): boolean {
  return view.members.has(kid) || view.p0_kid === kid;
}

/** Over-wrapping is the safe direction: merge never shrinks. */
export function merge(view: PinnedView, other: PinnedView): void {
  observeP0(view, other.p0_generation, other.p0_kid);
  for (const member of other.members) view.members.add(member);
}
