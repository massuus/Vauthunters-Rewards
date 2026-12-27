// Match artwork by the exact item resource path, never by the display name.
export function buildIndividualRewardArtIndex(setArtStore) {
  const index = new Map();
  const assets = Object.values(setArtStore || {});

  for (const asset of assets) {
    const paths = Array.isArray(asset?.rewardPaths) ? [...new Set(asset.rewardPaths)] : [];
    const image = asset?.image || asset?.images?.[0];
    // Set artwork is safe to reuse automatically only for a single-item set.
    if (paths.length === 1 && typeof image === 'string' && image && !index.has(paths[0])) {
      index.set(paths[0], image);
    }
  }

  // Explicit per-item artwork also works when a set has several variants,
  // or when the upstream catalog temporarily omits an archived reward.
  for (const asset of assets) {
    for (const [path, image] of Object.entries(asset?.individualImages || {})) {
      if (typeof image === 'string' && image) index.set(path, image);
    }
  }
  return index;
}
