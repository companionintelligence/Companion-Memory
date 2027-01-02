// Only fixed, data-free destinations survive the route alias and sign-in.
export function privatePlacesPath(hash: string) {
  if (hash === '#activities') {
    return '/memory/places#activities';
  }

  if (hash === '#twins') {
    return '/memory/places#twins';
  }

  return null;
}
