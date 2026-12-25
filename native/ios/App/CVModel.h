#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

@interface CVCubeTensor : NSObject
@property(nonatomic, readonly) NSData *data;
@property(nonatomic, readonly) NSArray<NSNumber *> *dims;
@end

@interface CVCubeModel : NSObject
- (instancetype)init NS_UNAVAILABLE;
- (nullable instancetype)initWithModelPath:(NSString *)path
                                    edge:(NSInteger)edge
                                   error:(NSError **)error NS_SWIFT_NAME(init(path:edge:));
- (nullable CVCubeTensor *)runWithBytes:(const void *)bytes
                                 count:(NSUInteger)count
                                 error:(NSError **)error NS_SWIFT_NAME(run(bytes:count:));
@property(nonatomic, readonly) NSString *backendDescription;
@property(nonatomic, readonly) NSString *diagnostics;
@end

NS_ASSUME_NONNULL_END
