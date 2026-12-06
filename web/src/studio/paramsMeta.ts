export const REAL_PARAM_META: Record<string, Record<string, unknown>> = {
  RCMAP_ROLL: {
    human_name: 'Roll channel',
    range: [1.0, 16.0],
    increment: 1.0
  },
  RCMAP_PITCH: {
    human_name: 'Pitch channel',
    range: [1.0, 16.0],
    increment: 1.0
  },
  RCMAP_THROTTLE: {
    human_name: 'Throttle channel',
    range: [1.0, 16.0],
    increment: 1.0
  },
  RCMAP_YAW: {
    human_name: 'Yaw channel',
    range: [1.0, 16.0],
    increment: 1.0
  },
  RC1_MIN: {
    human_name: 'RC min PWM',
    units: 'PWM',
    range: [800.0, 2200.0],
    increment: 1.0
  },
  RC1_MAX: {
    human_name: 'RC max PWM',
    units: 'PWM',
    range: [800.0, 2200.0],
    increment: 1.0
  },
  RC1_TRIM: {
    human_name: 'RC trim PWM',
    units: 'PWM',
    range: [800.0, 2200.0],
    increment: 1.0
  },
  RC1_DZ: {
    human_name: 'RC dead-zone',
    units: 'PWM',
    range: [0.0, 200.0]
  },
  COMPASS_USE: {
    human_name: 'Use compass for yaw',
    values: [
      {
        value: 0.0,
        text: 'Disabled'
      },
      {
        value: 1.0,
        text: 'Enabled'
      }
    ]
  },
  COMPASS_ORIENT: {
    human_name: 'Compass orientation',
    values: [
      {
        value: 0.0,
        text: 'None'
      },
      {
        value: 1.0,
        text: 'Yaw45'
      },
      {
        value: 2.0,
        text: 'Yaw90'
      },
      {
        value: 3.0,
        text: 'Yaw135'
      },
      {
        value: 4.0,
        text: 'Yaw180'
      },
      {
        value: 5.0,
        text: 'Yaw225'
      },
      {
        value: 6.0,
        text: 'Yaw270'
      },
      {
        value: 7.0,
        text: 'Yaw315'
      },
      {
        value: 8.0,
        text: 'Roll180'
      },
      {
        value: 9.0,
        text: 'Yaw45Roll180'
      },
      {
        value: 10.0,
        text: 'Yaw90Roll180'
      },
      {
        value: 11.0,
        text: 'Yaw135Roll180'
      },
      {
        value: 12.0,
        text: 'Pitch180'
      },
      {
        value: 13.0,
        text: 'Yaw225Roll180'
      },
      {
        value: 14.0,
        text: 'Yaw270Roll180'
      },
      {
        value: 15.0,
        text: 'Yaw315Roll180'
      },
      {
        value: 16.0,
        text: 'Roll90'
      },
      {
        value: 17.0,
        text: 'Yaw45Roll90'
      },
      {
        value: 18.0,
        text: 'Yaw90Roll90'
      },
      {
        value: 19.0,
        text: 'Yaw135Roll90'
      },
      {
        value: 20.0,
        text: 'Roll270'
      },
      {
        value: 21.0,
        text: 'Yaw45Roll270'
      },
      {
        value: 22.0,
        text: 'Yaw90Roll270'
      },
      {
        value: 23.0,
        text: 'Yaw135Roll270'
      },
      {
        value: 24.0,
        text: 'Pitch90'
      },
      {
        value: 25.0,
        text: 'Pitch270'
      },
      {
        value: 26.0,
        text: 'Yaw90Pitch180'
      },
      {
        value: 27.0,
        text: 'Yaw270Pitch180'
      },
      {
        value: 28.0,
        text: 'Pitch90Roll90'
      },
      {
        value: 29.0,
        text: 'Pitch90Roll180'
      },
      {
        value: 30.0,
        text: 'Pitch90Roll270'
      },
      {
        value: 31.0,
        text: 'Pitch180Roll90'
      },
      {
        value: 32.0,
        text: 'Pitch180Roll270'
      },
      {
        value: 33.0,
        text: 'Pitch270Roll90'
      },
      {
        value: 34.0,
        text: 'Pitch270Roll180'
      },
      {
        value: 35.0,
        text: 'Pitch270Roll270'
      },
      {
        value: 36.0,
        text: 'Yaw90Pitch180Roll90'
      },
      {
        value: 37.0,
        text: 'Yaw270Roll90'
      },
      {
        value: 38.0,
        text: 'Yaw293Pitch68Roll180'
      },
      {
        value: 39.0,
        text: 'Pitch315'
      }
    ]
  },
  COMPASS_OFS_X: {
    human_name: 'Compass offsets in milligauss on the X axis',
    units: 'mGauss',
    range: [-400.0, 400.0],
    increment: 1.0
  },
  COMPASS_OFS_Y: {
    human_name: 'Compass offsets in milligauss on the Y axis',
    units: 'mGauss',
    range: [-400.0, 400.0],
    increment: 1.0
  },
  COMPASS_OFS_Z: {
    human_name: 'Compass offsets in milligauss on the Z axis',
    units: 'mGauss',
    range: [-400.0, 400.0],
    increment: 1.0
  },
  COMPASS_DEC: {
    human_name: 'Compass declination',
    units: 'rad',
    range: [-3.142, 3.142],
    increment: 0.01
  },
  COMPASS_OFS2_X: {
    human_name: 'Compass2 offsets in milligauss on the X axis',
    units: 'mGauss',
    range: [-400.0, 400.0],
    increment: 1.0
  },
  COMPASS_OFS2_Y: {
    human_name: 'Compass2 offsets in milligauss on the Y axis',
    units: 'mGauss',
    range: [-400.0, 400.0],
    increment: 1.0
  },
  COMPASS_OFS2_Z: {
    human_name: 'Compass2 offsets in milligauss on the Z axis',
    units: 'mGauss',
    range: [-400.0, 400.0],
    increment: 1.0
  },
  COMPASS_OFS3_X: {
    human_name: 'Compass3 offsets in milligauss on the X axis',
    units: 'mGauss',
    range: [-400.0, 400.0],
    increment: 1.0
  },
  COMPASS_OFS3_Y: {
    human_name: 'Compass3 offsets in milligauss on the Y axis',
    units: 'mGauss',
    range: [-400.0, 400.0],
    increment: 1.0
  },
  COMPASS_OFS3_Z: {
    human_name: 'Compass3 offsets in milligauss on the Z axis',
    units: 'mGauss',
    range: [-400.0, 400.0],
    increment: 1.0
  },
  ARSPD_TYPE: {
    human_name: 'Airspeed type',
    values: [
      {
        value: 0.0,
        text: 'None'
      },
      {
        value: 1.0,
        text: 'I2C-MS4525D0'
      },
      {
        value: 2.0,
        text: 'Analog'
      },
      {
        value: 3.0,
        text: 'I2C-MS5525'
      },
      {
        value: 4.0,
        text: 'I2C-MS5525 (0x76)'
      },
      {
        value: 5.0,
        text: 'I2C-MS5525 (0x77)'
      },
      {
        value: 6.0,
        text: 'I2C-SDP3X'
      },
      {
        value: 7.0,
        text: 'I2C-DLVR-5in'
      },
      {
        value: 8.0,
        text: 'DroneCAN'
      },
      {
        value: 9.0,
        text: 'I2C-DLVR-10in'
      },
      {
        value: 10.0,
        text: 'I2C-DLVR-20in'
      },
      {
        value: 11.0,
        text: 'I2C-DLVR-30in'
      },
      {
        value: 12.0,
        text: 'I2C-DLVR-60in'
      },
      {
        value: 13.0,
        text: 'NMEA water speed'
      },
      {
        value: 14.0,
        text: 'MSP'
      },
      {
        value: 15.0,
        text: 'ASP5033'
      },
      {
        value: 16.0,
        text: 'ExternalAHRS'
      },
      {
        value: 17.0,
        text: 'AUAV-10in'
      },
      {
        value: 18.0,
        text: 'AUAV-5in'
      },
      {
        value: 19.0,
        text: 'AUAV-30in'
      },
      {
        value: 20.0,
        text: 'Scripting'
      },
      {
        value: 100.0,
        text: 'SITL'
      }
    ]
  },
  ARSPD_USE: {
    human_name: 'Airspeed use',
    values: [
      {
        value: 0.0,
        text: 'DoNotUse'
      },
      {
        value: 1.0,
        text: 'Use'
      },
      {
        value: 2.0,
        text: 'UseWhenZeroThrottle'
      }
    ]
  },
  ARSPD_RATIO: {
    human_name: 'Airspeed ratio',
    increment: 0.1
  },
  ARSPD_TUBE_ORDER: {
    human_name: 'Control pitot tube order',
    values: [
      {
        value: 0.0,
        text: 'Normal'
      },
      {
        value: 1.0,
        text: 'Swapped'
      },
      {
        value: 2.0,
        text: 'Auto Detect'
      }
    ]
  },
  ATC_RAT_RLL_P: {
    human_name: 'Roll axis rate controller P gain',
    units: 's/rad',
    range: [0.01, 0.5],
    increment: 0.005
  },
  ATC_RAT_RLL_I: {
    human_name: 'Roll axis rate controller I gain',
    units: '1/rad',
    range: [0.01, 2.0],
    increment: 0.01
  },
  ATC_RAT_RLL_D: {
    human_name: 'Roll axis rate controller D gain',
    units: 's^2/rad',
    range: [0.0, 0.05],
    increment: 0.001
  },
  ATC_RAT_PIT_P: {
    human_name: 'Pitch axis rate controller P gain',
    units: 's/rad',
    range: [0.01, 0.5],
    increment: 0.005
  },
  ATC_RAT_PIT_I: {
    human_name: 'Pitch axis rate controller I gain',
    units: '1/rad',
    range: [0.01, 2.0],
    increment: 0.01
  },
  ATC_RAT_PIT_D: {
    human_name: 'Pitch axis rate controller D gain',
    units: 's^2/rad',
    range: [0.0, 0.05],
    increment: 0.001
  },
  ATC_RAT_YAW_P: {
    human_name: 'Yaw axis rate controller P gain',
    units: 's/rad',
    range: [0.1, 2.5],
    increment: 0.005
  },
  ATC_RAT_YAW_I: {
    human_name: 'Yaw axis rate controller I gain',
    units: '1/rad',
    range: [0.01, 1.0],
    increment: 0.01
  },
  ATC_RAT_YAW_D: {
    human_name: 'Yaw axis rate controller D gain',
    units: 's^2/rad',
    range: [0.0, 0.02],
    increment: 0.001
  },
  BATT_MONITOR: {
    human_name: 'Battery monitoring',
    values: [
      {
        value: 0.0,
        text: 'Disabled'
      },
      {
        value: 28.0,
        text: 'AD7091R5'
      },
      {
        value: 31.0,
        text: 'Analog Current Only'
      },
      {
        value: 3.0,
        text: 'Analog Voltage Only'
      },
      {
        value: 4.0,
        text: 'Analog Voltage and Current'
      },
      {
        value: 6.0,
        text: 'Bebop'
      },
      {
        value: 8.0,
        text: 'DroneCAN-BatteryInfo'
      },
      {
        value: 27.0,
        text: 'EFI'
      },
      {
        value: 9.0,
        text: 'ESC'
      },
      {
        value: 11.0,
        text: 'FuelFlow'
      },
      {
        value: 24.0,
        text: 'FuelLevelAnalog'
      },
      {
        value: 12.0,
        text: 'FuelLevelPWM'
      },
      {
        value: 17.0,
        text: 'Generator-Elec'
      },
      {
        value: 18.0,
        text: 'Generator-Fuel'
      },
      {
        value: 26.0,
        text: 'INA239_SPI'
      },
      {
        value: 21.0,
        text: 'INA2XX (INA226 INA228 INA238 INA231 INA260)'
      },
      {
        value: 30.0,
        text: 'INA3221'
      },
      {
        value: 22.0,
        text: 'LTC2946'
      },
      {
        value: 20.0,
        text: 'MPPT'
      },
      {
        value: 15.0,
        text: 'NeoDesign'
      },
      {
        value: 19.0,
        text: 'Rotoye'
      },
      {
        value: 13.0,
        text: 'SMBUS-SUI3'
      },
      {
        value: 14.0,
        text: 'SMBUS-SUI6'
      },
      {
        value: 7.0,
        text: 'SMBus-Generic'
      },
      {
        value: 16.0,
        text: 'SMBus-Maxell'
      },
      {
        value: 29.0,
        text: 'Scripting'
      },
      {
        value: 5.0,
        text: 'Solo'
      },
      {
        value: 10.0,
        text: 'Sum Of Selected Monitors'
      },
      {
        value: 25.0,
        text: 'Synthetic Current and Analog Voltage'
      },
      {
        value: 32.0,
        text: 'TIBQ76952-I2C (Periph only)'
      },
      {
        value: 23.0,
        text: 'Torqeedo'
      }
    ]
  },
  BATT_CAPACITY: {
    human_name: 'Battery capacity',
    units: 'mAh',
    increment: 50.0
  },
  BATT_ARM_VOLT: {
    human_name: 'Required arming voltage',
    units: 'V',
    increment: 0.1
  },
  BATT_ARM_MAH: {
    human_name: 'Required arming remaining capacity',
    units: 'mAh',
    increment: 50.0
  },
  LOG_DISARMED: {
    human_name: 'Enable logging while disarmed',
    values: [
      {
        value: 0.0,
        text: 'Disabled'
      },
      {
        value: 1.0,
        text: 'Enabled'
      },
      {
        value: 2.0,
        text: 'Disabled on USB connection'
      },
      {
        value: 3.0,
        text: 'Discard log on reboot if never armed'
      }
    ]
  }
};

export const REAL_PARAM_DEFAULTS: Record<string, number> = {
  RCMAP_ROLL: 8.5,
  RCMAP_PITCH: 8.5,
  RCMAP_THROTTLE: 8.5,
  RCMAP_YAW: 8.5,
  RC1_MIN: 1100,
  RC1_MAX: 1900,
  RC1_TRIM: 1500,
  RC1_DZ: 100.0,
  COMPASS_USE: 1,
  COMPASS_ORIENT: 0.0,
  COMPASS_OFS_X: 0.0,
  COMPASS_OFS_Y: 0.0,
  COMPASS_OFS_Z: 0.0,
  COMPASS_DEC: 0.0,
  COMPASS_OFS2_X: 0.0,
  COMPASS_OFS2_Y: 0.0,
  COMPASS_OFS2_Z: 0.0,
  COMPASS_OFS3_X: 0.0,
  COMPASS_OFS3_Y: 0.0,
  COMPASS_OFS3_Z: 0.0,
  ARSPD_TYPE: 1,
  ARSPD_USE: 0.0,
  ARSPD_RATIO: 0,
  ARSPD_TUBE_ORDER: 0.0,
  ATC_RAT_RLL_P: 0.255,
  ATC_RAT_RLL_I: 1.005,
  ATC_RAT_RLL_D: 0.025,
  ATC_RAT_PIT_P: 0.255,
  ATC_RAT_PIT_I: 1.005,
  ATC_RAT_PIT_D: 0.025,
  ATC_RAT_YAW_P: 1.3,
  ATC_RAT_YAW_I: 0.505,
  ATC_RAT_YAW_D: 0.01,
  BATT_MONITOR: 4,
  BATT_CAPACITY: 0,
  BATT_ARM_VOLT: 0,
  BATT_ARM_MAH: 0,
  LOG_DISARMED: 0.0
};
