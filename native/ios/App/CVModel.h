#import <Foundation/Foundation.h>
#import "CubeCoreBridge.h"

NS_ASSUME_NONNULL_BEGIN

@interface CVCubeTensor : NSObject
@property(nonatomic, readonly) NSArray<NSNumber *> *dims;
@property(nonatomic, readonly) NSData *data;
@property(nonatomic, readonly) const float *floatBytes;
@property(nonatomic, readonly) NSInteger floatCount;
@end

@interface CVCubeModel : NSObject
@property(nonatomic, readonly) NSString *backendDescription;
@property(nonatomic, readonly) NSString *diagnostics;
@property(nonatomic, readonly) float *inputFloatPointer;
@property(nonatomic, readonly) NSUInteger inputByteCount;

- (nullable instancetype)initWithModelPath:(NSString *)path edge:(NSInteger)edge error:(NSError **)error
    NS_SWIFT_NAME(init(path:edge:));
- (nullable CVCubeTensor *)predictWithCurrentInput:(NSError **)error
    NS_SWIFT_NAME(predictWithCurrentInput());
- (nullable CVCubeTensor *)runWithBytes:(const void *)bytes count:(NSUInteger)count error:(NSError **)error
    NS_SWIFT_NAME(run(bytes:count:));
@end

NS_ASSUME_NONNULL_END
