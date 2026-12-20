// Keep historical ABI and deployment records readable. Neither a local
// artifact left over from an old build nor a case-insensitive volume should
// make a retired target eligible for compilation or deployment.
export function requireBuildTarget(name) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error('invalid contract name');
  if (name.toLowerCase() === 'miniappdicegameevm') {
    throw new Error('E-VRF1 retired contract: MiniAppDiceGameEVM');
  }
}
