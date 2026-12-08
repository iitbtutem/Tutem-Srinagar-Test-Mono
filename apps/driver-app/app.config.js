export default {
  expo: {
    name: "TUTEM Driver Srinagar",
    slug: "tutem-driver",
    version: "1.0.0",
    orientation: "portrait",
    icon: "./assets/images/icon.png",
    scheme: "tutem-driver",
    userInterfaceStyle: "automatic",
    newArchEnabled: true,
    splash: {
      image: "./assets/images/splash.png",
      resizeMode: "contain",
      backgroundColor: "#ffffff"
    },
    assetBundlePatterns: ["**/*"],
    ios: {
      supportsTablet: false,
      bundleIdentifier: "com.driver.tutem",
      icon: "./assets/images/icon.png",
      infoPlist: {
        NSCameraUsageDescription: "This app uses the camera to scan barcodes on event tickets.",
        NSLocationWhenInUseUsageDescription: "This app needs to access your location to track your ride.",
        NSLocationAlwaysAndWhenInUseUsageDescription: "This app needs to access your location to track your ride.",
        UIBackgroundModes: ["location", "fetch"],
        ITSAppUsesNonExemptEncryption: false
      },
      config: {
        googleMapsApiKey: process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY
      }
    },
    android: {
      softwareKeyboardLayoutMode: "pan",
      edgeToEdgeEnabled: true,
      // Required to allow HTTP (non-HTTPS) requests to the local Next.js dev server.
      // Android 9+ blocks cleartext HTTP traffic by default, causing
      // 'TypeError: Network request failed' for any http:// fetch call.
      usesCleartextTraffic: true,
      adaptiveIcon: {
        foregroundImage: "./assets/images/adaptive-icon.png",
        backgroundColor: "#ffffff"
      },
      package: "com.driver.tutem",
      // googleServicesFile: "./driver-google-services.json",
      googleServicesFile: "./driver-google-services-production.json",
      permissions: [
        "ACCESS_COARSE_LOCATION",
        "ACCESS_FINE_LOCATION",
        "ACCESS_BACKGROUND_LOCATION",
        "FOREGROUND_SERVICE",
        "FOREGROUND_SERVICE_LOCATION",
        "REQUEST_IGNORE_BATTERY_OPTIMIZATIONS"
      ],
      config: {
        googleMaps: {
          apiKey: process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY
        }
      }
    },
    web: {
      bundler: "metro",
      output: "static",
      favicon: "./assets/images/favicon.png"
    },
    plugins: [
      "expo-router",
      "@react-native-community/datetimepicker",
      "expo-secure-store",
      "expo-font",
      "expo-notifications",
      [
        "expo-location",
        {
          "locationAlwaysAndWhenInUsePermission": "Allow $(PRODUCT_NAME) to use your location.",
          "isAndroidBackgroundLocationEnabled": true,
          "isIosBackgroundLocationEnabled": true
        }
      ]
    ],
    experiments: {
      "typedRoutes": true
    },
    extra: {
      router: {},
      eas: {
        // projectId: "5975e692-ecf7-421f-aabb-3e6c78f69da6" //development
        projectId: "6f8c9c8c-005b-40db-bb54-e7c78bb7225a" //production
      },
      GOOGLE_MAPS_API_KEY: process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY
    }
  }
};
