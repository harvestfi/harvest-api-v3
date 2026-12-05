const { countFunctionCall } = require('../..')

// Cumulative AERO (wei) credited to `gauge`, emission cap applied, projected to the block's
// timestamp. Only meaningful as a difference between two heights, so `blockNumber` needs an
// archive-capable RPC. Returns 0 for a gauge that was not yet registered at that height.
const getProjectedCumulativeRewardShare = (gauge, instance, blockNumber) =>
  countFunctionCall(
    instance.methods.projectedCumulativeRewardShare(gauge).call(undefined, blockNumber),
  )

module.exports = {
  getProjectedCumulativeRewardShare,
}
