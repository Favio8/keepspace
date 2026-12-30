const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);
const workers = Number(process.env.KEEPSPACE_METRO_WORKERS);
if (Number.isInteger(workers) && workers > 0) config.maxWorkers = workers;

for (const extension of ['html', 'spz']) {
  if (!config.resolver.assetExts.includes(extension)) config.resolver.assetExts.push(extension);
}

module.exports = config;
