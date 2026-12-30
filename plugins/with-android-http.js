const { AndroidConfig, withAndroidManifest } = require('expo/config-plugins')

module.exports = function withAndroidHttp(config) {
  return withAndroidManifest(config, config => {
    const application = AndroidConfig.Manifest.getMainApplicationOrThrow(config.modResults)
    // The organization connection and model clients enforce their own explicit HTTP trust checks.
    application.$['android:usesCleartextTraffic'] = 'true'
    return config
  })
}
