#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

version=1.28.0
revision=da9b5e364c465de65c49d91e696cd6485270757f
# NuGet catalog hash for Microsoft's iOS xcframework package (the CocoaPods
# archive CDN is unavailable; see microsoft/onnxruntime#34408).
digest=2X2D0DH6dEzWfath6I3uzItsPBGxqYlRsPz3OFK7S9Tfk10McWdKGegNjT8KmOAtkSno3yTF9eo43mDvn9salw==
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl --fail --silent --show-error --location --proto '=https' \
  "https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime/$version/microsoft.ml.onnxruntime.$version.nupkg" \
  -o "$tmp/runtime.nupkg"
test "$(openssl dgst -sha512 -binary "$tmp/runtime.nupkg" | openssl base64 -A)" = "$digest"

c=Generated/ort/onnxruntime-c
objc=Generated/ort/onnxruntime-objc
mkdir -p "$c/Headers" "$objc"
unzip -qo "$tmp/runtime.nupkg" LICENSE -d "$c"
unzip -p "$tmp/runtime.nupkg" runtimes/ios/native/onnxruntime.xcframework.zip > "$tmp/framework.zip"
unzip -qo "$tmp/framework.zip" -d "$c"
cp "$c"/onnxruntime.xcframework/ios-arm64/onnxruntime.framework/Headers/*.h "$c/Headers/"

git -c advice.detachedHead=false clone --quiet --filter=blob:none --depth 1 --sparse \
  --branch "v$version" https://github.com/microsoft/onnxruntime.git "$tmp/source"
test "$(git -C "$tmp/source" rev-parse HEAD)" = "$revision"
git -C "$tmp/source" sparse-checkout set objectivec
cp -R "$tmp/source/objectivec" "$tmp/source/LICENSE" "$objc/"
for name in onnxruntime-c onnxruntime-objc; do
  curl --fail --silent --show-error --location --proto '=https' "https://trunk.cocoapods.org/api/v1/pods/$name/specs/$version" |
    jq -e --arg name "$name" --arg version "$version" 'select(.name == $name and .version == $version)' \
      > "Generated/ort/$name/$name.podspec.json"
  test -s "Generated/ort/$name/$name.podspec.json"
done
