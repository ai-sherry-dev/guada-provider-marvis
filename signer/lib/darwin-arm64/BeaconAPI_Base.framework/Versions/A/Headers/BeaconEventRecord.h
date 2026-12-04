//
//  BeaconEventRecord.h
//  BeaconAPI_Base
//
//  Created by jackhuali on 2020/4/24.
//  Copyright © 2020 tencent.com. All rights reserved.
//

#import <Foundation/Foundation.h>
#import "BeaconEvent.h"
#import "BeaconStorageBaseObject.h"
#import "BeaconWupEventRecordPackage.h"


NS_ASSUME_NONNULL_BEGIN

/**
  事件模型BeaconEvent的可持久化模型类, 一个record对象代表一条要存储和发送的事件
 */
@interface BeaconEventRecord : BeaconStorageBaseObject
/// appKey
@property (atomic, copy) NSString *appKey;
/// apn
@property (atomic, copy) NSString *apn;
/// srcIp
@property (atomic, copy) NSString *srcIp;
/// code
@property (atomic, copy) NSString *code;
/// eventTime
@property (atomic, assign) long long eventTime;
/// success
@property (atomic, assign) BOOL success;
/// 类型
@property (atomic, assign) int eventType;
/// 是否实时事件
@property (atomic, assign) BOOL realTime;
/// 事件参数
@property (atomic, strong) NSDictionary *params;

- (BeaconWupEventRecord *)createWUPModel;

- (id)initWithEvent:(BeaconEvent *)event;

/// 修改是否是长连接(A156)
- (void)updateEventRecordIsLongConnection:(BOOL)isLongConnection;
@end

NS_ASSUME_NONNULL_END

