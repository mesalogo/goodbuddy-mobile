const { withAppBuildGradle } = require('expo/config-plugins')

module.exports = function withAndroidReleaseSigning(config) {
  return withAppBuildGradle(config, config => {
    const source = config.modResults.contents
    const marker = '    signingConfigs {'
    const release = /(?:    )release\s*\{\s*(?:\/\/[^\n]*\n\s*)*signingConfig signingConfigs\.debug/
    if (source.includes('GOODBUDDY_ANDROID_KEYSTORE')) return config
    if (!source.includes(marker) || !release.test(source)) throw new Error('Unsupported Android signing configuration')
    config.modResults.contents = source.replace(marker, `${marker}
        release {
            def keyFile = System.getenv('GOODBUDDY_ANDROID_KEYSTORE')
            if (keyFile) {
                storeFile file(keyFile)
                storePassword System.getenv('GOODBUDDY_ANDROID_STORE_PASSWORD')
                keyAlias System.getenv('GOODBUDDY_ANDROID_KEY_ALIAS')
                keyPassword System.getenv('GOODBUDDY_ANDROID_KEY_PASSWORD')
            }
        }`).replace(release, `    release {
            signingConfig signingConfigs.release`)
    return config
  })
}
