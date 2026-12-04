//
//  Beacon.h
//  BeaconAPI_Base
//
//  Created by jackhuali on 2020/4/6.
//  Copyright © 2020 tencent.com. All rights reserved.
//

#import <Foundation/Foundation.h>
#import "BeaconResult.h"
#import "BeaconEvent.h"
#import "BeaconBaseInfoModel.h"
#if BEACON_DEPEND_QIMEI
#if TARGET_OS_OSX
#import <QimeiSDKMac/QimeiService.h>
#else
#import <QimeiSDK/QimeiSDK.h>
#endif
#endif
#import "BeaconReportConfig.h"
#import "BeaconWnsTransferArgs.h"
#import "BeaconMsfSendArgs.h"
#import "BeaconCallBackManager.h"
NS_ASSUME_NONNULL_BEGIN


typedef void (^BeaconWnsTransferCallback)(BeaconWnsTransferArgs *beaconArgs, BeaconWnsTransferResult *beaconResult);
typedef void (^BeaconMsfSendCallback)(BeaconMsfSendResult *beaconResult);
/**
  长连接网络数据传输的适配协议(可选):当业务对灯塔上报数据实时性有要求时,可开启长连接上报功能.
  开启此功能需要业务集成维纳斯SDK. 初始化维纳斯SDK并实现维纳斯SDK数据传输的代理接口.
 */
@protocol BeaconTransferProtocal <NSObject>
@optional
/// 维纳斯SDK数据传输的代理接口
- (void)transferArgs:(BeaconWnsTransferArgs *)beaconArgs
            delegate:(BeaconWnsTransferCallback)beaconCallBack;

/**
 * MSFSDK数据传输的代理接口
 * callbackManager: 回调管理类. 收到msf回调后,接入层可以通过BeaconCallBackManager单例对象,直接调用callBackSendResult回传结果.4.1.36版本msfSDK 是通过代理回调结果,为了简化接入层逻辑,所以这里构建了BeaconCallBackManager中间层.
 * return: sequenceId. 接入层需要保证sequenceId合法,非法id(如:0,nil,NULL)灯塔会拦截走原通道, 非法情况下继续调 MSF,有可能造成数据重复.
 */
- (NSInteger)sendArgs:(BeaconMsfSendArgs *)beaconArgs callback:(BeaconCallBackManager *)callbackManager;


@end

/// BeaconMttProtocal穿上甲日志协议
@protocol BeaconMttProtocal <NSObject>
- (void)mttLog:(NSString *)message
          file:(const char *)file
      function:(const char *)function
          line:(NSUInteger)line
      threadID:(NSInteger)threadID
        module:(NSString *)module
        folder:(int)folder level:(int)level;

@end

extern BOOL BeaconHasStarted;

/**
  上报模块的接口类:提供SDK对外API
 */
@interface BeaconReport : NSObject

/// 原来使用的设备标识符，通过OMGID SDK获取
@property (copy, nullable) NSString *omgId;

/// 渠道ID
@property (copy, nullable) NSString *channelId;

/// 是否开启严苛模式，默认为NO，严苛模式开启时用于上线前排查问题, SDK会主动触发crash, 上线务必关闭!!!
@property (assign) BOOL strictMode;

/// 设置本地调试时控制台输出的日志级别：1 fetal, 2 error, 3 warn, 4 info, debug, 5 debug, 10 all, 默认为0，不打印日志
/// 线上正式环境，必须设置为0关闭此日志
@property (nonatomic, assign) int logLevel;

/// 是否采集WiFiMac地址，参数为NO时不采集，默认采集，如果需要关闭则需要在初始化前设置为NO
@property (assign) BOOL collectMacEnable DEPRECATED_MSG_ATTRIBUTE("4.2.74以后不再采集,如需使用请自行采集后通过[BeaconReport.sharedInstance setWifiName:/setWifiMac:]填充");

/// 是否采集idfa,参数为NO时不采集，默认采集，如果需要关闭则需要在初始化前设置为NO
@property (assign) BOOL collectIdfaEnable DEPRECATED_MSG_ATTRIBUTE("4.2.74以后不再采集,如需使用请自行采集后通过[BeaconReport.sharedInstance setIDFA:]填充");


/// 是否采集idfv，默认采集。无特殊情况不要关闭 ! 若关闭后务必在授权后填充IDFV(setIDFV:)
@property (assign) BOOL collectIdfvEnable;

/// 网络数据传输通道代理
@property (nonatomic, weak) id<BeaconTransferProtocal> transferDelegate;

/// 穿山甲日志代理
@property (nonatomic, weak) id<BeaconMttProtocal> mttDelegate;

@property (nonatomic, strong) NSString *customDocumentPath;

+ (BeaconReport *)sharedInstance;

/**
 * 初始化接口，开启灯塔服务，会向服务器查询策略，初始化各个模块的默认数据上传器等
 * 1.宿主(应用)集成灯塔时:
 *     a:建议在didFinishLaunchingWithOptions中最早位置调用灯塔,避免其他组件SDK提前初始化灯塔而引起数据错误问题.
 *     b:应用中多份组件SDK同时使用灯塔,强烈建议配置BeaconInfo.plist文件记录beacon_main_appkey,
 *       配置后灯塔初始化以配置文件为准,所以务必确保配置文件appkey正确!! 非必要情况不要修改配置文件!!
 * 2.二方(中台,组件)SDK集成灯塔:
 *     a:使用公版灯塔(和宿主共用)情况下, 禁止调用此方法!!!
 *     b:使用前缀版本灯塔情况下,需要调用此方法. 通常一个二方SDK业务对应一份前缀版本灯塔,彼此是相互隔离.
 * @param appKey 各业务在灯塔平台申请的业务唯一标识
 * @param config 全局配置，可配置一些开关和策略等
 */
- (void)startWithAppkey:(NSString *)appKey config:(nullable BeaconReportConfig *)config;

/// 上报事件
/// @param event 事件，包括所有用户行为事件、APP启动事件等，事件的具体定义参考BeaconEvent模型类
/// @return 返回事件上报结果，此同步返回的结果只代表事件符合上报要求，可以进行上报，
///         但不一定代表事件当前已成功上报到服务端，有可能存在事件在本地缓存并等待上报等情况
- (BeaconReportResult *)reportEvent:(BeaconEvent *)event;

/// 给指定的appKey设置附加参数，此appKey的所有事件都会带上这些参数
/// @param additionalParams 附加参数
/// @param appKey 各业务在灯塔平台申请的业务唯一标识
/// @return 返回设置参数结果,参数非法将返回NO, 设置成功返回 YES. (参数类型要求是:NSNumber 和 NSString)
- (BOOL)setAdditionalParams:(NSDictionary *)additionalParams forAppKey:(NSString *)appKey;

/// 给指定的appKey设置userId
/// @param userId 用户唯一标识符
/// @param appKey 各业务在灯塔平台申请的业务唯一标识
- (void)setUserId:(NSString *)userId forAppKey:(NSString *)appKey;

/// 给指定的appKey设置openid
/// @param openId 小程序、H5设置的开放平台的id
/// @param appKey 各业务在灯塔平台申请的业务唯一标识
- (void)setOpenId:(NSString *)openId forAppKey:(NSString *)appKey;


#if BEACON_DEPEND_QIMEI
/// 同步获取对应appkey的qimei,可以在未初始化灯塔前调用
- (nullable QimeiContent *)getQimeiForAppKey:(NSString *)appKey;
 
/// 异步获取对应appkey的qimei，可以在未初始化灯塔前调用
- (void)getQimeiWithBlock:(void (^)(QimeiContent * _Nullable qimei))block forAppKey:(NSString *)appkey;

#else
/**
 * 设置O16和O36参数
 *
 * 场景:宿主方(业务)使用OStarSDK联合灯塔SDK外网版本进行事件上报时,必须要调用此API,否则统计数据将无法使用!!!
 * 集成步骤:为了确保O16或O36的覆盖率,需要业务保存上次解密出的O16和O36,调用顺序建议:
 *       1. 在didFinishLaunchingWithOptions中初始化OStarSDK;
 *       2. 读取本地缓存的 O16 和 O36,并用 OStar 检测是否有效;
 *       3. O16和O36有效则填充灯塔; 无效则请求O16和O36(请求方式参考OStar文档),异步请求回来再更新本地缓存并填充灯塔;
 *       4. 初始化灯塔SDK
 * 详细资料可以参考OStarSDK文件附带文档.
 */
- (void)setOStarO16:(NSString *)o16 o36:(nullable NSString *)o36;

/// 把OStarSDK的版本号透传给灯塔
- (void)setOStarVersion:(NSString *)ostarVersion;
#endif

/// 默认不采集idfa,由需采集idfa的应用宿主填充.
- (void)setIDFA:(NSString *)idfa;

/// 默认采集IDFV,业务如有关闭IDFV,用户同意隐私采集后,需填充给灯塔
- (void)setIDFV:(NSString *)idfv;

/// 设置wifiName. 用户授权隐私数据采集后,可统一采集后填充到灯塔
- (void)setWifiName:(NSString *)wifiName;

/// 设置wifiMac. 用户授权隐私数据采集后,可统一采集后填充到灯塔
- (void)setWifiMac:(NSString *)wifiMac;


/// 获取所有灯塔已默认采集的公参
- (BeaconBaseInfoModel *)getCommonParams;

///Socket上报开启/关闭接口，默认YES，如果需要关闭则需要设置为NO
- (void)setSocketOnOff:(BOOL)yesOrNo;

/// 设置指定appKey的事件上报最大重试次数
/// @param maxRetryCount 最大重试次数，范围[3, 100]，默认不限制重试次数
/// @param appKey 各业务在大同平台申请的业务唯一标识
/// @discussion 当事件上报失败时，SDK会自动重试。设置此值后，超过重试次数的事件将被丢弃。
///             设置为0表示不重试，设置为负数或不设置表示不限制重试次数。
- (void)setMaxRetryCount:(NSInteger)maxRetryCount forAppKey:(NSString *)appKey;

/// 获取指定appKey的事件上报最大重试次数
/// @param appKey 各业务在大同平台申请的业务唯一标识
/// @return 最大重试次数，-1表示不限制
- (NSInteger)getMaxRetryCountForAppKey:(NSString *)appKey;

#if TARGET_OS_OSX
- (void)setNetworkType:(NSString *)network;

- (void)setAppVersion:(NSString *)appVersion;
#endif
@end


NS_ASSUME_NONNULL_END

#define BEACON_SDK_VERSION @"4.2.75.17.mac"
