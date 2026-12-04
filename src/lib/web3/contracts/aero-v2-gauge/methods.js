const { countFunctionCall } = require('../..')

const getVoter = instance => countFunctionCall(instance.methods.voter().call())
const getStakingToken = instance => countFunctionCall(instance.methods.stakingToken().call())
const getTotalSupply = (instance, blockNumber) =>
  countFunctionCall(instance.methods.totalSupply().call(undefined, blockNumber))

module.exports = {
  getVoter,
  getStakingToken,
  getTotalSupply,
}
