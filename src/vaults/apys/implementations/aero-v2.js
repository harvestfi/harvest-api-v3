const BigNumber = require('bignumber.js')
const { web3BASE } = require('../../../lib/web3')
const { aeroV2Gauge, aeroV2Voter } = require('../../../lib/web3/contracts')
const { getCachedContract } = require('../../../lib/web3/contractCache')
const { getTokenPrice } = require('../../../prices')
const { CHAIN_IDS } = require('../../../lib/constants')
const logger = require('../../../lib/logger')

const SECONDS_PER_YEAR = 60 * 60 * 24 * 365.25

// Trailing windows the realized emission rate is measured over, longest first. 24h smooths out the
// emission-cap resets (every ~10 min on capped gauges) yet still follows vote shifts within a day.
// The 1h window serves gauges registered less than 24h ago, and RPCs without day-old state.
const WINDOWS_SECONDS = [24 * 60 * 60, 60 * 60]

// Base block time is not constant (2s until 2026-11-05, 0.2s since), so the window is located from
// the measured block time and its length is taken from block timestamps, never from block counts.
const BLOCK_TIME_SAMPLE = 10000

const getWindow = async (web3, windowSeconds) => {
  // web3 v4 returns BigInt here; mixing it with a Number throws, so normalise first.
  const latest = Number(await web3.eth.getBlockNumber())
  const [latestBlock, sampleBlock] = await Promise.all([
    web3.eth.getBlock(latest),
    web3.eth.getBlock(latest - BLOCK_TIME_SAMPLE),
  ])
  const latestTs = Number(latestBlock.timestamp)
  const secondsPerBlock = (latestTs - Number(sampleBlock.timestamp)) / BLOCK_TIME_SAMPLE
  if (!(secondsPerBlock > 0)) {
    throw new Error(`cannot measure the block time at block ${latest}`)
  }

  const past = latest - Math.round(windowSeconds / secondsPerBlock)
  const pastTs = Number((await web3.eth.getBlock(past)).timestamp)

  return { latest, latestTs, past, pastTs }
}

// AERO (wei) per second credited to the gauge over the window, and its staked LP at the window's
// end. Null when the window cannot be measured: the RPC cannot serve its start (reading a day back
// needs archive state), or the voter had not registered the gauge yet then - it reports 0, which
// would count the gauge's whole history as one window.
const measureWindow = async (web3, gauge, gaugeInstance, voterInstance, windowSeconds) => {
  try {
    const { latest, latestTs, past, pastTs } = await getWindow(web3, windowSeconds)

    const [shareNow, sharePast, totalSupply] = await Promise.all([
      aeroV2Voter.methods.getProjectedCumulativeRewardShare(gauge, voterInstance, latest),
      aeroV2Voter.methods.getProjectedCumulativeRewardShare(gauge, voterInstance, past),
      aeroV2Gauge.methods.getTotalSupply(gaugeInstance, latest),
    ])

    if (new BigNumber(sharePast).isZero()) {
      return null
    }

    return {
      rewardPerSecond: new BigNumber(shareNow).minus(sharePast).div(latestTs - pastTs),
      staked: new BigNumber(totalSupply),
    }
  } catch (error) {
    logger.error(`aero-v2 ${windowSeconds}s window of gauge ${gauge} failed: ${error.message}`)
    return null
  }
}

// Emissions APR for stakers of an Aero (MetaDEX) V2 gauge on Base.
//
// These gauges have no rewardRate()/periodFinish()/rewardToken(): the LeafVoter credits each gauge
// continuously, min(emissionCap, weight * emissionsPerVP), and the gauge splits what it is credited
// pro rata over its staked LP. A claim mints the reward token (AERO) 1:1 - the 5% team share is
// minted on top, not taken from stakers - and the swap fees of staked LP go to voters, so the
// stakers' yield is emissions only.
//
// The rate is the growth of voter.projectedCumulativeRewardShare(gauge) (cap applied) over a
// trailing window, divided by the CURRENT staked supply, so it follows TVL changes immediately:
//
//   apr = rewardPerSecond * SECONDS_PER_YEAR * rewardPrice / (totalSupply * lpPrice) * 100 * reduction
//
// Reward token and LP both have 18 decimals. Returns 0 rather than throwing on any failure: a throw
// would fail the whole Base vault batch, and the pollers would republish stale data for every vault.
const getApy = async (underlying, gauge, rewardToken, reduction = '1') => {
  try {
    const web3 = web3BASE

    const gaugeInstance = getCachedContract({
      web3,
      abi: aeroV2Gauge.contract.abi,
      address: gauge,
    })

    // Guards against a mistyped Gauge in addresses.json, which would otherwise report another
    // pool's APR without any error.
    const stakingToken = await aeroV2Gauge.methods.getStakingToken(gaugeInstance)
    if (stakingToken.toLowerCase() !== underlying.toLowerCase()) {
      logger.error(`aero-v2 getApy: gauge ${gauge} stakes ${stakingToken}, not ${underlying}`)
      return '0'
    }

    const voterInstance = getCachedContract({
      web3,
      abi: aeroV2Voter.contract.abi,
      address: await aeroV2Gauge.methods.getVoter(gaugeInstance),
    })

    for (const windowSeconds of WINDOWS_SECONDS) {
      const measured = await measureWindow(web3, gauge, gaugeInstance, voterInstance, windowSeconds)
      if (!measured) {
        continue
      }

      const { rewardPerSecond, staked } = measured
      if (staked.isZero()) {
        return '0'
      }

      const rewardPrice = await getTokenPrice(rewardToken, CHAIN_IDS.BASE)
      const lpPrice = await getTokenPrice(underlying, CHAIN_IDS.BASE)

      const rewardUsdPerYear = rewardPerSecond.times(SECONDS_PER_YEAR).times(rewardPrice).div(1e18)
      const stakedUsd = staked.times(lpPrice).div(1e18)

      const apr = rewardUsdPerYear.div(stakedUsd).times(100).times(reduction)

      if (!apr.isFinite() || apr.isLessThan(0)) {
        return '0'
      }

      return apr.toFixed()
    }

    return '0'
  } catch (error) {
    logger.error(`aero-v2 getApy(${gauge}) failed`, error)
    return '0'
  }
}

module.exports = {
  getApy,
}
