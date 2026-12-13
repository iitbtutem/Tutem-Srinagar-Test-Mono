import { ConvexError, v } from "convex/values";
import { paginationOptsValidator } from "convex/server";
import { internalMutation, internalQuery, query } from "../_generated/server";
import {
  authenticatedMutation,
  authenticatedQuery,
  driverMutation,
  driverQuery,
  riderQuery,
} from "../helpers/sessionFunctions";
import type { Doc } from "../_generated/dataModel";
import { TWENTY_FOUR_HOURS, METERS_IN_KM } from "../CONSTANTS";
import { s3Client } from "../s3";
import { GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { internal } from "../_generated/api";
import { validateRideDistance } from "../helpers/rideDistance";

export type NearbyDriverResult = {
  driver: Doc<"driver"> & {
    userDetails: Doc<"user"> & { profilePictureKey?: string };
    organization: Doc<"organization">;
    rating: {
      average: number | null;
      totalRatings: number;
    };
  };
  vehicle: Doc<"vehicle">;
  fare: number;
  cords: { latitude: number; longitude: number };
};

export const getNearbyDriversQueryResultInternal = internalQuery({
  args: {
    driversInfo: v.array(
      v.object({
        driverId: v.id("driver"),
        latitude: v.number(),
        longitude: v.number(),
      }),
    ),
    genderMatch: v.boolean(),
    filters: v.array(
      v.union(v.literal("Bike"), v.literal("Cab"), v.literal("Auto")),
    ),
    distance: v.number(),
    riderId: v.id("rider"),
  },
  handler: async (ctx, args) => {
    const { driversInfo } = args;
    const rider = await ctx.db.get(args.riderId);
    if (rider === null) throw new ConvexError("Invalid user");
    if (rider.isBlacklisted === true)
      throw new ConvexError("Rider is blacklisted");
    const riderUser = await ctx.db.get(rider.userId);
    if (riderUser === null) throw new ConvexError("Invalid user");

    const settings = await ctx.db.query("rideSettings").first();
    const MaxRideRequest = settings?.maxDriverRideRequests ?? 3;

    const drivers = await Promise.all(
      driversInfo.map(async (driver) => {
        const driverDetails = await ctx.db.get(driver.driverId);

        if (
          driverDetails === null ||
          driverDetails.isAvailableForRide === false ||
          driverDetails.isBlacklisted === true || 
          driverDetails.userId === rider.userId
        )
          return null;

        const existingRequests = await ctx.db
          .query("ride")
          .withIndex("by_driver", (q) => q.eq("driverId", driverDetails._id))
          .filter((q) => q.eq(q.field("requestStatus"), "Pending"))
          .collect();

        if (existingRequests.length >= MaxRideRequest) return null;

        const userDetails = await ctx.db.get(driverDetails.userId);
        console.log("userDetails", userDetails);
        if (userDetails === null) return null;

        const profilePictureUri = userDetails.profilePictureKey
          ? await getSignedUrl(
              s3Client,
              new GetObjectCommand({
                Bucket: process.env.MINIO_BUCKET,
                Key: userDetails.profilePictureKey,
              }),
              { expiresIn: 300 },
            )
          : undefined;

        if (
          args.genderMatch === true &&
          userDetails.gender !== riderUser.gender
        )
          return null;

        if (
          driverDetails.genderMatching &&
          riderUser.gender !== userDetails.gender
        )
          return null;

        const vehicle = await ctx.db
          .query("vehicle")
          .withIndex("by_owner", (q) => q.eq("ownerId", driverDetails._id))
          .first();
        if (vehicle === null) return null;

        if (args.filters.length > 0 && !args.filters.includes(vehicle.class)) {
          return null;
        }

        const driverRatings = await ctx.db
          .query("ratings")
          .withIndex("by_driver", (q) => q.eq("driverId", driverDetails._id))
          .filter((q) => q.eq(q.field("raterType"), "Rider"))
          .collect();

        const averageRating =
          driverRatings.length === 0
            ? null
            : driverRatings.reduce((sum, r) => sum + r.score, 0) /
              driverRatings.length;

        const organization = await ctx.db.get(driverDetails.organizationId);
        if (organization === null || organization.isSuspended === true)
          return null;

        const organizationRate = await ctx.db
          .query("organizationsRate")
          .withIndex("by_organization", (q) =>
            q.eq("organizationId", organization._id),
          )
          .filter((q) => q.eq(q.field("vehicleClass"), vehicle.class))
          .first();

        if (organizationRate === null) return null;

        const chargableDistanceInKms =
          (args.distance - organizationRate.baseDistance) / METERS_IN_KM;
        const fare =
          chargableDistanceInKms > 0
            ? organizationRate.baseDistanceRate +
              chargableDistanceInKms * organizationRate.ratePerKm
            : organizationRate.baseDistanceRate;

        return {
          driver: {
            ...driverDetails,
            organization,
            userDetails: {
              ...userDetails,
              profilePictureKey: profilePictureUri,
            },
            rating: {
              average: averageRating
                ? Math.round(averageRating * 10) / 10
                : null,
              totalRatings: driverRatings.length,
            },
          },
          vehicle: vehicle,
          fare: Math.round(fare),
          cords: {
            latitude: driver.latitude,
            longitude: driver.longitude,
          },
        };
      }),
    );

    const nearbyDriversWithDetails = drivers.filter((d) => d !== null);

    return nearbyDriversWithDetails;
  },
});

export const bookRideInternal = internalMutation({
  args: {
    riderId: v.id("rider"),
    driverId: v.id("driver"),
    fare: v.number(),
    pickup: v.object({
      address: v.string(),
      latitude: v.number(),
      longitude: v.number(),
    }),
    destination: v.object({
      address: v.string(),
      latitude: v.number(),
      longitude: v.number(),
    }),
    distance: v.number(),
    expectedDuration: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const rider = await ctx.db.get(args.riderId);
    if (rider === null) throw new ConvexError("Invalid user");
    if (rider.isBlacklisted === true)
      throw new ConvexError("Rider is blacklisted");
    const driver = await ctx.db.get(args.driverId);
    if (driver === null) throw new ConvexError("Driver doesn't exist");
    if (driver.isBlacklisted === true)
      throw new ConvexError("Driver is blacklisted");

    const organization = await ctx.db.get(driver.organizationId);
    if (organization === null)
      throw new ConvexError("Driver doesn't belong to any organisation");
    if (organization.isSuspended === true)
      throw new ConvexError("Driver belongs to a suspended organisation");

    if (rider.userId === driver.userId)
      throw new ConvexError("Driver and rider cannot be same user");

    if (driver.isAvailableForRide === false || driver.isOnline === false)
      throw new ConvexError("Driver not available");

    const existingRide = await ctx.db
      .query("ride")
      .withIndex("by_rider", (q) => q.eq("riderId", rider._id))
      .filter((q) =>
        q.or(
          q.eq(q.field("status"), "Active"),
          q.eq(q.field("status"), "Open"),
        ),
      )
      .first();

    if (existingRide !== null)
      throw new ConvexError("Can't book multiple rides at the same time");

    const settings = await ctx.db.query("rideSettings").first();
    validateRideDistance(args.distance, settings);

    const rideId = await ctx.db.insert("ride", {
      riderId: rider._id,
      driverId: driver._id,
      requestStatus: "Pending",
      status: "Open",
      distance: args.distance,
      expectedDuration: args.expectedDuration,
      fare: args.fare,
      pickup: args.pickup,
      destination: args.destination,
      hasReachedDestination: false,
      requestedAt: Date.now(),
      updatedAt: Date.now(),
    });

    const responseTime = settings?.driverResponseTime ?? 10;

    await ctx.scheduler.runAfter(
      responseTime * 60 * 1000,
      internal.routes.rides.markNoResponseInternal,
      { rideId },
    );

    return {
      rideId,
      driverExpoPushToken: driver.expoPushToken,
    };
  },
});

export const markNoResponseInternal = internalMutation({
  args: {
    rideId: v.id("ride"),
  },
  handler: async (ctx, args) => {
    const ride = await ctx.db.get(args.rideId);
    if (ride === null) throw new ConvexError("Ride not found");
    if (ride.requestStatus !== "Pending") return;

    await ctx.db.patch(ride._id, {
      requestStatus: "No Response",
      updatedAt: Date.now(),
    });

    const rider = await ctx.db.get(ride.riderId);
    if (rider === null) throw new ConvexError("Invalid user");
  },
});

export const changeDriverInternal = internalMutation({
  args: {
    rideId: v.id("ride"),
    riderId: v.id("rider"),
    driverId: v.id("driver"),
  },
  handler: async (ctx, args) => {
    const ride = await ctx.db.get(args.rideId);
    if (ride === null || ride.riderId !== args.riderId)
      throw new ConvexError("Ride not found");

    const driver = await ctx.db.get(ride.driverId);
    if (driver === null) throw new ConvexError("Driver not found");

    const newDriver = await ctx.db.get(args.driverId);
    if (
      newDriver === null ||
      newDriver.isAvailableForRide === false ||
      newDriver.isOnline === false ||
      newDriver.isBlacklisted === true
    )
      throw new ConvexError(
        newDriver === null
          ? "Driver not found"
          : newDriver.isBlacklisted === true
            ? "Driver is blacklisted"
            : "Driver not available for ride",
      );

    const organization = await ctx.db.get(newDriver.organizationId);
    if (organization === null)
      throw new ConvexError("Driver doesn't belong to any organisation");
    if (organization.isSuspended === true)
      throw new ConvexError("Driver belongs to a suspended organisation");

    if (
      driver &&
      driver.isAvailableForRide === false &&
      ride.requestStatus === "Accepted"
    ) {
      await ctx.db.patch(driver._id, {
        isAvailableForRide: true,
      });
    }

    await ctx.db.patch(ride._id, {
      updatedAt: Date.now(),
      requestedAt: Date.now(),
      driverId: args.driverId,
      requestStatus: "Pending",
    });

    const settings = await ctx.db.query("rideSettings").first();
    const responseTime = settings?.driverResponseTime ?? 10;

    await ctx.scheduler.runAfter(
      responseTime * 60 * 1000,
      internal.routes.rides.markNoResponseInternal,
      { rideId: args.rideId },
    );

    return ride;
  },
});

export const cancelRideInternal = internalMutation({
  args: {
    riderId: v.id("rider"),
    rideId: v.id("ride"),
    reason: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const rider = await ctx.db.get(args.riderId);
    if (rider === null) throw new ConvexError("Invalid user");

    const ride = await ctx.db.get(args.rideId);

    if (ride === null || ride.riderId !== rider._id)
      throw new ConvexError("Ride not found");

    if (ride.status !== "Open" && ride.status !== "Driver Arrived")
      throw new ConvexError("Ride cannot be cancelled at this stage");

    const driver = await ctx.db.get(ride.driverId);
    if (driver === null) throw new ConvexError("Invalid user");

    await ctx.db.patch(ride._id, {
      status: "Canceled",
      updatedAt: Date.now(),
    });

    if (args.reason) {
      await ctx.db.insert("rideReasons", {
        rideId: ride._id,
        reason: args.reason,
        // driverId omitted — indicates this is the rider's reason
      });
    }

    if (
      driver.isAvailableForRide === false &&
      ride.requestStatus === "Accepted"
    ) {
      await ctx.db.patch(driver._id, {
        isAvailableForRide: true,
      });
    }

    return ride.requestStatus === "Accepted" ? driver.expoPushToken : undefined;
  },
});

export const riderAbortRideInternal = internalMutation({
  args: {
    rideId: v.id("ride"),
    riderId: v.id("rider"),
    reason: v.string(),
    calculatedFare: v.number(),
    distance: v.number(),
    dropOff: v.optional(
      v.object({
        address: v.string(),
        latitude: v.number(),
        longitude: v.number(),
      }),
    ),
  },
  handler: async (ctx, args) => {
    const rider = await ctx.db.get(args.riderId);
    if (rider === null) throw new ConvexError("Invalid user");

    const ride = await ctx.db.get(args.rideId);
    if (ride === null || ride.riderId !== rider._id)
      throw new ConvexError("Ride not found");

    if (ride.status !== "Active")
      throw new ConvexError("Can only abort an active ride");

    await ctx.db.patch(ride._id, {
      status: "Abort",
      distance: args.distance,
      fare: args.calculatedFare,
      dropOff: args.dropOff,
      updatedAt: Date.now(),
    });

    // driverId is omitted to mark this as the rider's reason
    await ctx.db.insert("rideReasons", {
      rideId: ride._id,
      reason: args.reason,
    });

    const driver = await ctx.db.get(ride.driverId);
    if (driver === null) return;

    if (
      driver.isAvailableForRide === false &&
      ride.requestStatus === "Accepted"
    ) {
      await ctx.db.patch(driver._id, {
        isAvailableForRide: true,
      });
    }

    return driver?.expoPushToken;
  },
});

export const driverCancelRideInternal = internalMutation({
  args: {
    rideId: v.id("ride"),
    driverId: v.id("driver"),
    reason: v.string(),
    distance: v.optional(v.number()),
    calculatedFare: v.optional(v.number()),
    dropOff: v.optional(
      v.object({
        address: v.string(),
        latitude: v.number(),
        longitude: v.number(),
      }),
    ),
  },
  handler: async (ctx, args) => {
    const driver = await ctx.db.get(args.driverId);
    if (driver === null) throw new ConvexError("Invalid user");

    console.log("DOL : ", args.dropOff);

    const ride = await ctx.db.get(args.rideId);

    if (ride === null || ride.driverId !== driver._id)
      throw new ConvexError("Ride not found");

    if (ride.status === "Completed")
      throw new ConvexError("Cannot cancel completed ride");

    if (ride.status === "Canceled")
      throw new ConvexError("Ride is already canceled");

    const rider = await ctx.db.get(ride.riderId);
    if (rider === null) throw new ConvexError("Invalid user");

    if (ride.status === "Active") {
      if (args.calculatedFare === undefined || args.distance === undefined) {
        throw new ConvexError("Failed to cancel ride. Try again.");
      }
      await ctx.db.patch(ride._id, {
        status: "Abort",
        dropOff: args.dropOff,
        distance: args.distance,
        fare: args.calculatedFare,
        updatedAt: Date.now(),
      });
    } else {
      await ctx.db.patch(ride._id, {
        status: "Open",
        requestStatus: "Rejected",
        updatedAt: Date.now(),
      });
    }

    await ctx.db.insert("rideReasons", {
      rideId: ride._id,
      driverId: ride.driverId,
      reason: args.reason,
    });

    await ctx.db.patch(driver._id, {
      isAvailableForRide: true,
    });

    return rider.expoPushToken;
  },
});

export const getDetailsInternal = internalQuery({
  args: {
    id: v.id("ride"),
  },
  handler: async (ctx, args) => {
    const ride = await ctx.db.get(args.id);
    if (ride === null) throw new ConvexError("Ride not found");
    return ride;
  },
});

export const rideOrganizationRateInternal = internalQuery({
  args: {
    id: v.id("ride"),
  },
  handler: async (ctx, args) => {
    const ride = await ctx.db.get(args.id);
    if (ride === null) throw new ConvexError("Ride not found");

    const driver = await ctx.db.get(ride.driverId);
    if (driver === null) throw new ConvexError("Invalid user");

    const vehicle = await ctx.db
      .query("vehicle")
      .withIndex("by_owner", (q) => q.eq("ownerId", driver._id))
      .first();
    if (vehicle === null)
      throw new ConvexError("Driver has no vehicle registered");

    const organization = await ctx.db.get(driver.organizationId);
    if (organization === null)
      throw new ConvexError("Driver is not associated with any organization");

    const organizationRate = await ctx.db
      .query("organizationsRate")
      .withIndex("by_organization", (q) =>
        q.eq("organizationId", organization._id),
      )
      .filter((q) => q.eq(q.field("vehicleClass"), vehicle.class))
      .first();
    if (organizationRate === null)
      throw new ConvexError("Organization has no rates configured");

    return {
      organizationRate,
      ride,
    };
  },
});

export const rejectRideInternal = internalMutation({
  args: {
    driverId: v.id("driver"),
    rideId: v.id("ride"),
  },
  handler: async (ctx, args) => {
    const driver = await ctx.db.get(args.driverId);
    if (driver === null) throw new ConvexError("Invalid user");

    const ride = await ctx.db
      .query("ride")
      .filter((q) =>
        q.and(
          q.eq(q.field("_id"), args.rideId),
          q.eq(q.field("driverId"), driver._id),
        ),
      )
      .first();
    if (ride === null) throw new ConvexError("Ride not found");

    if (ride.status !== "Open")
      throw new ConvexError("Ride cannot rejected at this stage");

    const rider = await ctx.db.get(ride.riderId);
    if (rider === null) throw new ConvexError("Invalid user");

    await ctx.db.patch("ride", ride._id, {
      requestStatus: "Rejected",
      updatedAt: Date.now(),
    });

    return rider.expoPushToken;
  },
});

export const acceptRideInternal = internalMutation({
  args: {
    driverId: v.id("driver"),
    rideId: v.id("ride"),
  },
  handler: async (ctx, args) => {
    const driver = await ctx.db.get(args.driverId);
    if (driver === null) throw new ConvexError("Invalid user");

    const ride = await ctx.db.get(args.rideId);

    if (ride === null || ride.driverId !== args.driverId)
      throw new ConvexError("Ride not found");

    const rider = await ctx.db.get(ride.riderId);
    if (rider === null) throw new ConvexError("Invalid rider");

    if (ride.status !== "Open")
      throw new ConvexError("Ride cannot be started at this stage");

    await ctx.db.patch(ride._id, {
      requestStatus: "Accepted",
      acceptedAt: Date.now(),
      updatedAt: Date.now(),
    });

    const existingRideRequests = await ctx.db
      .query("ride")
      .withIndex("by_driver", (q) => q.eq("driverId", driver._id))
      .filter((q) =>
        q.and(
          q.neq(q.field("_id"), ride._id),
          q.eq(q.field("requestStatus"), "Pending"),
        ),
      )
      .collect();

    if (existingRideRequests.length !== 0) {
      await Promise.all(
        existingRideRequests.map((rideRequest) =>
          ctx.db.patch(rideRequest._id, {
            requestStatus: "No Response",
            updatedAt: Date.now(),
          }),
        ),
      );
    }

    await ctx.db.patch(driver._id, {
      isAvailableForRide: false,
    });

    return rider.expoPushToken;
  },
});

export const getRiderCurrentRideById = riderQuery({
  args: {
    id: v.id("ride"),
  },
  handler: async (ctx, args) => {
    const ride = await ctx.db.get(args.id);

    if (ride === null) throw new ConvexError("Ride is not available");

    const rider = await ctx.db.get(ride.riderId);
    if (rider === null) throw new ConvexError("Invalid user");

    const riderDetails = await ctx.db.get(rider.userId);
    if (riderDetails === null) throw new ConvexError("Invalid user");

    const driver = await ctx.db.get(ride.driverId);
    if (driver === null) throw new ConvexError("Invalid driver");

    const vehicle = await ctx.db
      .query("vehicle")
      .withIndex("by_owner", (q) => q.eq("ownerId", driver._id))
      .first();

    const driverDetails = await ctx.db.get(driver.userId);
    if (driverDetails === null) throw new ConvexError("Invalid Driver");

    const driverRatings = await ctx.db
      .query("ratings")
      .withIndex("by_driver", (q) => q.eq("driverId", driver._id))
      .filter((q) => q.eq(q.field("raterType"), "Rider"))
      .collect();

    const driverAverageRating =
      driverRatings.length === 0
        ? null
        : driverRatings.reduce((sum, r) => sum + r.score, 0) /
          driverRatings.length;

    const driverProfilePictureUri = driverDetails.profilePictureKey
      ? await getSignedUrl(
          s3Client,
          new GetObjectCommand({
            Bucket: process.env.MINIO_BUCKET,
            Key: driverDetails.profilePictureKey,
          }),
          { expiresIn: 300 },
        )
      : undefined;

    const rideReasons = await ctx.db
      .query("rideReasons")
      .withIndex("by_ride", (q) => q.eq("rideId", ride._id))
      .collect();

    return {
      ...ride,
      otp: ride.status === "Driver Arrived" ? ride.otp : null,
      rideReasons,
      rider: {
        ...rider,
        userDetails: {
          ...riderDetails,
        },
      },
      vehicle,
      driver: {
        ...driver,
        rating: {
          average: driverAverageRating
            ? Math.round(driverAverageRating * 10) / 10
            : null,
          totalRatings: driverRatings.length,
        },
        userDetails: {
          ...driverDetails,
          profilePictureKey: driverProfilePictureUri,
        },
      },
    };
  },
});

export const getRiderCurrentRideByRiderId = riderQuery({
  args: {
    riderId: v.id("rider"),
  },
  handler: async (ctx, args) => {
    const ride = await ctx.db
      .query("ride")
      .withIndex("by_rider", (q) => q.eq("riderId", args.riderId))
      .filter((q) =>
        q.or(
          q.eq(q.field("status"), "Open"),
          q.eq(q.field("status"), "Driver Arrived"),
          q.eq(q.field("status"), "Active"),
        ),
      )
      .first();
    if (ride === null) return null;

    const rider = await ctx.db.get(ride.riderId);
    if (rider === null) throw new ConvexError("Invalid user");

    const riderDetails = await ctx.db.get(rider.userId);
    if (riderDetails === null) throw new ConvexError("Invalid user");

    const driver = await ctx.db.get(ride.driverId);
    if (driver === null) throw new ConvexError("Invalid driver");

    const vehicle = await ctx.db
      .query("vehicle")
      .withIndex("by_owner", (q) => q.eq("ownerId", driver._id))
      .first();

    const user = await ctx.db.get(driver.userId);

    const ratings = await ctx.db
      .query("ratings")
      .withIndex("by_driver", (q) => q.eq("driverId", driver._id))
      .filter((q) => q.eq(q.field("raterType"), "Rider"))
      .collect();

    const averageRating =
      ratings.length === 0
        ? null
        : ratings.reduce((sum, r) => sum + r.score, 0) / ratings.length;
    const totalRating = ratings.length;

    const profilePictureUri = user?.profilePictureKey
      ? await getSignedUrl(
          s3Client,
          new GetObjectCommand({
            Bucket: process.env.MINIO_BUCKET,
            Key: user.profilePictureKey,
          }),
          { expiresIn: 300 },
        )
      : undefined;

    return {
      ...ride,
      otp: ride.status === "Driver Arrived" ? ride.otp : null,
      rider: {
        ...rider,
        userDetails: riderDetails,
      },
      vehicle,
      driver: {
        ...driver,
        averageRating,
        totalRating,
        userDetails: {
          ...user,
          profilePictureKey: profilePictureUri,
        },
      },
    };
  },
});

export const getRiderHistory = riderQuery({
  args: {
    riderId: v.id("rider"),
    paginationOpts: paginationOptsValidator,
    statuses: v.optional(
      v.array(
        v.union(
          v.literal("Completed"),
          v.literal("Canceled"),
          v.literal("Abort"),
        ),
      ),
    ),
  },
  handler: async (ctx, args) => {
    const rider = await ctx.db.get(args.riderId);
    if (rider === null) throw new ConvexError("Invalid user");

    const paginatedRides = await ctx.db
      .query("ride")
      .withIndex("by_rider", (q) => q.eq("riderId", args.riderId))
      .filter((q) => {
        const statusConditions =
          args.statuses && args.statuses?.length > 0
            ? args.statuses?.map((status) => q.eq(q.field("status"), status))
            : [
                q.eq(q.field("status"), "Completed"),
                q.eq(q.field("status"), "Canceled"),
                q.eq(q.field("status"), "Abort"),
              ];

        return q.or(...statusConditions);
      })
      .order("desc")
      .paginate(args.paginationOpts);

    const ridesWithDrivers = await Promise.all(
      paginatedRides.page.map(async (ride) => {
        const driver = await ctx.db.get(ride.driverId);
        if (driver === null) return { ...ride, driver: null };

        const userDetails = await ctx.db.get(driver.userId);
        if (userDetails === null) return { ...ride, driver: null };

        // Fetch all ratings where this driver was rated BY riders
        const riderRatings = rider
          ? await ctx.db
              .query("ratings")
              .withIndex("by_driver", (q) => q.eq("driverId", driver._id))
              .filter((q) => q.eq(q.field("raterType"), "Rider"))
              .collect()
          : [];

        // Compute average rating
        const averageRating =
          riderRatings.length > 0
            ? riderRatings.reduce((sum, r) => sum + r.score, 0) /
              riderRatings.length
            : null;

        const profilePictureUri = userDetails.profilePictureKey
          ? await getSignedUrl(
              s3Client,
              new GetObjectCommand({
                Bucket: process.env.MINIO_BUCKET,
                Key: userDetails.profilePictureKey,
              }),
              { expiresIn: 300 },
            )
          : undefined;

        return {
          ...ride,
          driver: {
            ...driver,
            userDetails: {
              ...userDetails,
              profilePictureKey: profilePictureUri,
            },
            rating: {
              average: averageRating
                ? Math.round(averageRating * 10) / 10
                : null,
              totalRatings: riderRatings.length,
            },
          },
        };
      }),
    );

    return { ...paginatedRides, page: ridesWithDrivers };
  },
});

export const getDriverCurrentRideById = driverQuery({
  args: {
    id: v.id("ride"),
  },
  handler: async (ctx, args) => {
    const ride = await ctx.db.get(args.id);

    if (ride === null) throw new ConvexError("Ride is not available");

    const rider = await ctx.db.get(ride.riderId);
    if (rider === null) throw new ConvexError("Invalid user");

    const riderDetails = await ctx.db.get(rider.userId);
    if (riderDetails === null) throw new ConvexError("Invalid user");

    const riderRatings = await ctx.db
      .query("ratings")
      .withIndex("by_rider", (q) => q.eq("riderId", rider._id))
      .filter((q) => q.eq(q.field("raterType"), "Driver"))
      .collect();

    const riderAverageRating =
      riderRatings.length === 0
        ? null
        : riderRatings.reduce((sum, r) => sum + r.score, 0) /
          riderRatings.length;

    const riderProfilePictureUri = riderDetails.profilePictureKey
      ? await getSignedUrl(
          s3Client,
          new GetObjectCommand({
            Bucket: process.env.MINIO_BUCKET,
            Key: riderDetails.profilePictureKey,
          }),
          { expiresIn: 300 },
        )
      : undefined;
    const rideReasons = await ctx.db
      .query("rideReasons")
      .withIndex("by_ride", (q) => q.eq("rideId", ride._id))
      .collect();

    return {
      ...ride,
      otp: ride.status === "Driver Arrived" ? ride.otp : null,
      rideReasons,
      rider: {
        ...rider,
        rating: {
          average: riderAverageRating
            ? Math.round(riderAverageRating * 10) / 10
            : null,
          totalRatings: riderRatings.length,
        },
        userDetails: {
          ...riderDetails,
          profilePictureKey: riderProfilePictureUri,
        },
      },
    };
  },
});

export const getDriverCurrentRideByDriverId = driverQuery({
  args: {
    driverId: v.id("driver"),
  },
  handler: async (ctx, args) => {
    const driver = await ctx.db.get(args.driverId);
    if (driver === null) throw new ConvexError("Invalid user");

    const rides = await ctx.db
      .query("ride")
      .withIndex("by_driver", (q) => q.eq("driverId", args.driverId))
      .filter((q) =>
        q.and(
          q.eq(q.field("requestStatus"), "Accepted"), //not necessary
          q.or(
            q.eq(q.field("status"), "Active"),
            q.eq(q.field("status"), "Open"),
            q.eq(q.field("status"), "Driver Arrived"),
          ),
        ),
      )
      .collect();

    if (rides.length === 0) return null;

    const ride = rides.find((r) => r.status === "Active") ?? rides[0];
    if (!ride) return null;

    const rider = await ctx.db.get(ride.riderId);
    if (rider === null) return null;

    const riderUser = await ctx.db.get(rider.userId);
    if (riderUser === null) throw new ConvexError("Invalid rider");
    const riderRatings = await ctx.db
      .query("ratings")
      .withIndex("by_rider", (q) => q.eq("riderId", rider._id))
      .filter((q) => q.eq(q.field("raterType"), "Driver"))
      .collect();

    const riderAverageRating =
      riderRatings.length > 0
        ? riderRatings.reduce((sum, r) => sum + r.score, 0) /
          riderRatings.length
        : null;

    const riderProfilePictureUri = riderUser.profilePictureKey
      ? await getSignedUrl(
          s3Client,
          new GetObjectCommand({
            Bucket: process.env.MINIO_BUCKET,
            Key: riderUser.profilePictureKey,
          }),
          { expiresIn: 300 },
        )
      : undefined;

    const { otp, ...rideDetails } = ride; //prevent otp from sending to driver

    return {
      ...rideDetails,
      rider: {
        ...rider,
        details: {
          ...riderUser,
          profilePictureKey: riderProfilePictureUri,
        },
        ratings: {
          average:
            riderAverageRating !== undefined && riderAverageRating !== null
              ? Math.min(
                  5,
                  Math.max(0, Math.round(riderAverageRating * 10) / 10),
                )
              : null,
          totalRatings: riderRatings.length,
        },
      },
    };
  },
});

export const getDriverRide = driverQuery({
  args: {
    id: v.id("ride"),
  },
  handler: async (ctx, args) => {
    const isDriver = await ctx.db
      .query("driver")
      .withIndex("by_user", (q) => q.eq("userId", ctx.user._id))
      .first();

    const ride = await ctx.db.get(args.id);
    if (
      ride === null ||
      ((ride.requestStatus === "Rejected" ||
        ride.requestStatus === "No Response") &&
        isDriver)
    )
      return null;

    const rider = await ctx.db.get(ride.riderId);
    if (rider === null) return null;

    const driver = await ctx.db.get(ride.driverId);
    if (driver === null) return null;

    // 2. Fetch user profile linked to rider
    const riderUser = await ctx.db.get(rider.userId);
    if (riderUser === null) throw new ConvexError("Invalid rider");
    const driverUser = await ctx.db.get(driver.userId);
    if (driverUser === null) throw new ConvexError("Invalid user");

    const riderRatings = await ctx.db
      .query("ratings")
      .withIndex("by_rider", (q) => q.eq("riderId", rider._id))
      .filter((q) => q.eq(q.field("raterType"), "Driver"))
      .collect();

    const riderAverageRating =
      riderRatings.length > 0
        ? riderRatings.reduce((sum, r) => sum + r.score, 0) /
          riderRatings.length
        : null;

    const riderProfilePictureUri = riderUser.profilePictureKey
      ? await getSignedUrl(
          s3Client,
          new GetObjectCommand({
            Bucket: process.env.MINIO_BUCKET,
            Key: riderUser.profilePictureKey,
          }),
          { expiresIn: 300 },
        )
      : undefined;

    const paymentQrCodeKey = driver.paymentQrCodeKey
      ? await getSignedUrl(
          s3Client,
          new GetObjectCommand({
            Bucket: process.env.MINIO_BUCKET,
            Key: driver.paymentQrCodeKey,
          }),
          { expiresIn: 300 },
        )
      : undefined;

    const rideRatings = await ctx.db
      .query("ratings")
      .withIndex("by_ride", (q) => q.eq("rideId", ride._id))
      .collect();

    const rideReasons = await ctx.db
      .query("rideReasons")
      .withIndex("by_ride", (q) => q.eq("rideId", ride._id))
      .filter((q) =>
        q.or(
          q.eq(q.field("driverId"), ride.driverId),
          q.eq(q.field("driverId"), undefined),
        ),
      )
      .collect();

    const { otp, ...rideDetails } = ride; //prevent otp from sending to driver

    return {
      ...rideDetails,
      ratings: rideRatings,
      rideReasons,
      driverPaymentQrCodeKey: paymentQrCodeKey,
      rider: {
        ...rider,
        details: {
          ...riderUser,
          profilePictureKey: riderProfilePictureUri,
        },
        ratings: {
          average:
            riderAverageRating !== undefined && riderAverageRating !== null
              ? Math.min(
                  5,
                  Math.max(0, Math.round(riderAverageRating * 10) / 10),
                )
              : null,
          totalRatings: riderRatings.length,
        },
      },
    };
  },
});

export const getRiderRide = riderQuery({
  args: {
    id: v.id("ride"),
  },
  handler: async (ctx, args) => {
    const ride = await ctx.db.get(args.id);
    if (ride === null) throw new ConvexError("Ride not found");

    const driver = await ctx.db.get(ride.driverId);
    if (driver === null) return null;

    // 2. Fetch user profile linked to rider
    const driverUser = await ctx.db.get(driver.userId);
    if (driverUser === null) throw new ConvexError("Invalid user");

    const driverRatings = await ctx.db
      .query("ratings")
      .withIndex("by_driver", (q) => q.eq("driverId", driver._id))
      .filter((q) => q.eq(q.field("raterType"), "Rider"))
      .collect();

    const driverAverageRating =
      driverRatings.length > 0
        ? driverRatings.reduce((sum, r) => sum + r.score, 0) /
          driverRatings.length
        : null;

    const driverProfilePictureUri = driverUser.profilePictureKey
      ? await getSignedUrl(
          s3Client,
          new GetObjectCommand({
            Bucket: process.env.MINIO_BUCKET,
            Key: driverUser.profilePictureKey,
          }),
          { expiresIn: 300 },
        )
      : undefined;

    const paymentQrCodeKey = driver.paymentQrCodeKey
      ? await getSignedUrl(
          s3Client,
          new GetObjectCommand({
            Bucket: process.env.MINIO_BUCKET,
            Key: driver.paymentQrCodeKey,
          }),
          { expiresIn: 300 },
        )
      : undefined;

    const rideRatings = await ctx.db
      .query("ratings")
      .withIndex("by_ride", (q) => q.eq("rideId", ride._id))
      .collect();

    const rideReasons = await ctx.db
      .query("rideReasons")
      .withIndex("by_ride", (q) => q.eq("rideId", ride._id))
      .filter((q) =>
        q.or(
          q.eq(q.field("driverId"), ride.driverId),
          q.eq(q.field("driverId"), undefined),
        ),
      )
      .collect();

    return {
      ...ride,
      ratings: rideRatings,
      rideReasons,
      driver: {
        ...driver,
        paymentQrCodeKey,
        details: {
          ...driverUser,
          profilePictureKey: driverProfilePictureUri,
        },
        ratings: {
          average:
            driverAverageRating !== undefined && driverAverageRating !== null
              ? Math.min(
                  5,
                  Math.max(0, Math.round(driverAverageRating * 10) / 10),
                )
              : null,
          totalRatings: driverRatings.length,
        },
      },
    };
  },
});

export const getRideRequests = driverQuery({
  args: {
    driverId: v.id("driver"),
  },
  handler: async (ctx, args) => {
    const driver = await ctx.db.get(args.driverId);
    if (driver === null) throw new ConvexError("Invalid user");

    const rides = await ctx.db
      .query("ride")
      .withIndex("by_driver", (q) => q.eq("driverId", args.driverId))
      .filter((q) =>
        q.and(
          q.eq(q.field("status"), "Open"),
          q.eq(q.field("requestStatus"), "Pending"),
        ),
      )
      .collect();

    const ridesWithDetails = await Promise.all(
      rides.map(async (ride) => {
        // 1. Fetch rider record
        const rider = await ctx.db.get(ride.riderId);

        // 2. Fetch user profile linked to rider
        const riderUser = rider ? await ctx.db.get(rider.userId) : null;
        if (riderUser === null) return;

        // 3. Fetch all ratings where this rider was rated BY drivers (i.e. driver rated the rider)
        const riderRatings = rider
          ? await ctx.db
              .query("ratings")
              .withIndex("by_rider", (q) => q.eq("riderId", rider._id))
              .filter((q) => q.eq(q.field("raterType"), "Driver"))
              .collect()
          : [];

        // 4. Compute average rating
        const averageRating =
          riderRatings.length > 0
            ? riderRatings.reduce((sum, r) => sum + r.score, 0) /
              riderRatings.length
            : null;

        const profilePictureUri = riderUser.profilePictureKey
          ? await getSignedUrl(
              s3Client,
              new GetObjectCommand({
                Bucket: process.env.MINIO_BUCKET,
                Key: riderUser.profilePictureKey,
              }),
              { expiresIn: 300 },
            )
          : undefined;

        if (rider === null || riderUser === null) return;

        return {
          ...ride,
          rider: {
            _id: rider._id,
            isVerified: rider.isVerified,
            expoPushToken: rider.expoPushToken,
            details: {
              ...riderUser,
              profilePictureKey: profilePictureUri,
            },
            ratings: {
              average: averageRating
                ? Math.round(averageRating * 10) / 10
                : null,
              totalRatings: riderRatings.length,
            },
          },
        };
      }),
    );

    return ridesWithDetails;
  },
});

export const getDriverHistory = driverQuery({
  args: {
    driverId: v.id("driver"),
    paginationOpts: paginationOptsValidator,
    statuses: v.optional(
      v.array(v.union(v.literal("Completed"), v.literal("Abort"))),
    ),
  },
  handler: async (ctx, args) => {
    const driver = await ctx.db.get(args.driverId);
    if (driver === null) throw new ConvexError("Invalid user");

    const paginatedRides = await ctx.db
      .query("ride")
      .withIndex("by_driver", (q) => q.eq("driverId", driver._id))
      .filter((q) => {
        const statusConditions =
          args.statuses && args.statuses?.length > 0
            ? args.statuses?.map((status) => q.eq(q.field("status"), status))
            : [
                q.eq(q.field("status"), "Completed"),
                q.eq(q.field("status"), "Abort"),
              ];

        return q.or(...statusConditions);
      })
      .order("desc")
      .paginate(args.paginationOpts);

    const ridesWithRiders = await Promise.all(
      paginatedRides.page.map(async (ride) => {
        const rider = await ctx.db.get(ride.riderId);
        if (rider === null) return { ...ride, rider: null };

        const userDetails = await ctx.db.get(rider.userId);
        if (userDetails === null) return { ...ride, rider: null };

        // Fetch all ratings where this rider was rated BY drivers
        const riderRatings = rider
          ? await ctx.db
              .query("ratings")
              .withIndex("by_rider", (q) => q.eq("riderId", rider._id))
              .filter((q) => q.eq(q.field("raterType"), "Driver"))
              .collect()
          : [];

        // Compute average rating
        const averageRating =
          riderRatings.length > 0
            ? riderRatings.reduce((sum, r) => sum + r.score, 0) /
              riderRatings.length
            : null;

        const profilePictureUri = userDetails.profilePictureKey
          ? await getSignedUrl(
              s3Client,
              new GetObjectCommand({
                Bucket: process.env.MINIO_BUCKET,
                Key: userDetails.profilePictureKey,
              }),
              { expiresIn: 300 },
            )
          : undefined;

        return {
          ...ride,
          rider: {
            ...rider,
            userDetails: {
              ...userDetails,
              profilePictureKey: profilePictureUri,
            },
            rating: {
              average: averageRating
                ? Math.round(averageRating * 10) / 10
                : null,
              totalRatings: riderRatings.length,
            },
          },
        };
      }),
    );

    return { ...paginatedRides, page: ridesWithRiders };
  },
});

export const getRideToStart = query({
  args: {
    id: v.id("ride"),
    driverId: v.id("driver"),
  },
  handler: async (ctx, args) => {
    const ride = await ctx.db.get(args.id);

    if (
      !ride ||
      ride.driverId !== args.driverId ||
      ride.status !== "Driver Arrived" ||
      ride.requestStatus !== "Accepted"
    ) {
      return null;
    }

    // if (ride === null) throw new ConvexError("ride not found");
    // if (ride.status === "Active")
    //   throw new ConvexError("ride is already active");
    // if (ride.status === "Completed")
    //   throw new ConvexError("ride is already completed");
    // if (ride.status === "Canceled")
    //   throw new ConvexError("ride has been canceled");

    return ride;
  },
});

export const driverArrivedInternal = internalMutation({
  args: {
    rideId: v.id("ride"),
    driverId: v.id("driver"),
    otp: v.number(),
  },
  handler: async (ctx, args) => {
    const ride = await ctx.db.get(args.rideId);
    if (ride === null || ride.driverId !== args.driverId)
      throw new ConvexError("Ride not found");

    const rider = await ctx.db.get(ride.riderId);
    if (rider === null) throw new ConvexError("Ride has invalid rider");

    await ctx.db.patch(ride._id, {
      otp: args.otp,
      status: "Driver Arrived",
      updatedAt: Date.now(),
      arrivedAt: Date.now(),
    });

    return rider.expoPushToken;
  },
});

export const generateRideOtpInternal = internalMutation({
  args: {
    id: v.id("ride"),
    otp: v.number(),
  },
  handler: async (ctx, args) => {
    const ride = await ctx.db.get(args.id);
    if (ride === null) throw new ConvexError("Ride not found");

    const rider = await ctx.db.get(ride.riderId);
    if (rider === null) throw new ConvexError("Rider details not found");

    await ctx.db.patch(ride._id, {
      otp: args.otp,
      updatedAt: Date.now(),
    });

    return rider.expoPushToken;
  },
});

export const startRideInternal = internalMutation({
  args: {
    driverId: v.id("driver"),
    rideId: v.id("ride"),
    otp: v.number(),
  },
  handler: async (ctx, args) => {
    const driver = await ctx.db.get(args.driverId);
    if (driver === null) throw new ConvexError("Invalid user");

    const ride = await ctx.db.get(args.rideId);

    if (ride === null || ride.driverId !== args.driverId)
      throw new ConvexError("Ride not found");
    if (ride.status !== "Driver Arrived")
      throw new ConvexError("Ride cannot be started at this stage");
    if (ride.requestStatus !== "Accepted")
      throw new ConvexError("Ride has not been accepted yet");
    if (ride.otp === undefined) throw new ConvexError("Otp not generated yet");
    if (ride.otp !== args.otp) throw new ConvexError("Invalid Otp");

    const rider = await ctx.db.get(ride.riderId);
    if (rider === null) throw new ConvexError("Invalid rider");

    await ctx.db.patch(ride._id, {
      status: "Active",
      startedAt: Date.now(),
      updatedAt: Date.now(),
    });

    return rider.expoPushToken;
  },
});

export const hasReachedDestination = driverMutation({
  args: {
    rideId: v.id("ride"),
    driverId: v.id("driver"),
  },
  handler: async (ctx, args) => {
    const ride = await ctx.db.get(args.rideId);
    if (
      ride === null ||
      ride.status !== "Active" ||
      ride.hasReachedDestination === true
    )
      return;
    if (ride.driverId !== args.driverId) throw new ConvexError("Invalid user");

    await ctx.db.patch(ride._id, {
      hasReachedDestination: true,
    });
  },
});

export const completeRideInternal = internalMutation({
  args: {
    driverId: v.id("driver"),
    rideId: v.id("ride"),
    distance: v.number(),
    calculatedFare: v.number(),
    dropOff: v.optional(
      v.object({
        address: v.string(),
        latitude: v.number(),
        longitude: v.number(),
      }),
    ),
  },
  handler: async (ctx, args) => {
    const driver = await ctx.db.get(args.driverId);
    if (driver === null) throw new ConvexError("Invalid user");

    const ride = await ctx.db.get(args.rideId);

    if (ride === null || ride.driverId !== args.driverId)
      throw new ConvexError("Ride not found");
    if (ride.status !== "Active")
      throw new ConvexError("Ride cannot be completed at this stage");

    if (ride.hasReachedDestination === false)
      throw new ConvexError(
        "You can only complete ride once you reach destination",
      );

    const rider = await ctx.db.get(ride.riderId);
    if (rider === null) throw new ConvexError("Invalid rider");

    await ctx.db.patch(ride._id, {
      status: "Completed",
      dropOff: args.dropOff,
      distance: args.distance,
      fare: args.calculatedFare,
      completedAt: Date.now(),
      updatedAt: Date.now(),
    });

    // Mark driver as available again
    await ctx.db.patch(args.driverId, {
      isAvailableForRide: true,
    });

    return rider.expoPushToken;
  },
});

export const submitRating = authenticatedMutation({
  args: {
    rideId: v.id("ride"),
    raterType: v.union(v.literal("Rider"), v.literal("Driver")),
    raterId: v.union(v.id("rider"), v.id("driver")),
    score: v.number(),
    comment: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    if (args.score < 1 || args.score > 5) {
      throw new ConvexError("Score must be between 1 and 5");
    }

    const ride = await ctx.db.get(args.rideId);
    if (ride === null) throw new ConvexError("Ride not found");
    if (ride.status !== "Completed" && ride.status !== "Abort")
      throw new ConvexError("Can only rate completed rides");
    if (ride.riderId !== args.raterId && ride.driverId !== args.raterId)
      throw new ConvexError("Invalid user");

    // Prevent duplicate: same ride + same raterType
    const existing = await ctx.db
      .query("ratings")
      .withIndex("by_ride", (q) => q.eq("rideId", ride._id))
      .filter((q) => q.eq(q.field("raterType"), args.raterType))
      .first();

    if (existing !== null)
      throw new ConvexError("You have already rated this ride");

    await ctx.db.insert("ratings", {
      rideId: args.rideId,
      riderId: ride.riderId,
      driverId: ride.driverId,
      raterType: args.raterType,
      score: args.score,
      comment: args.comment,
    });
  },
});

// Get both ratings for a single ride
export const getRideRatings = authenticatedQuery({
  args: {
    rideId: v.id("ride"),
  },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("ratings")
      .withIndex("by_ride", (q) => q.eq("rideId", args.rideId))
      .collect();
  },
});

// Get all ratings received by a driver + their average
export const getDriverRatings = authenticatedQuery({
  args: {
    driverId: v.id("driver"),
  },
  handler: async (ctx, args) => {
    const driver = await ctx.db.get(args.driverId);
    if (driver === null) throw new ConvexError("Driver not found");

    // raterType "rider" means the rider rated the driver
    const ratings = await ctx.db
      .query("ratings")
      .withIndex("by_driver", (q) => q.eq("driverId", args.driverId))
      .filter((q) => q.eq(q.field("raterType"), "Rider"))
      .collect();

    const average =
      ratings.length === 0
        ? null
        : ratings.reduce((sum, r) => sum + r.score, 0) / ratings.length;

    return { ratings, average, total: ratings.length };
  },
});

// Get all ratings received by a rider + their average
export const getRiderRatings = authenticatedQuery({
  args: {
    riderId: v.id("rider"),
  },
  handler: async (ctx, args) => {
    const rider = await ctx.db.get(args.riderId);
    if (rider === null) throw new ConvexError("Rider not found");

    // raterType "driver" means the driver rated the rider
    const ratings = await ctx.db
      .query("ratings")
      .withIndex("by_rider", (q) => q.eq("riderId", args.riderId))
      .filter((q) => q.eq(q.field("raterType"), "Driver"))
      .collect();

    const average =
      ratings.length === 0
        ? null
        : ratings.reduce((sum, r) => sum + r.score, 0) / ratings.length;

    return { ratings, average, total: ratings.length };
  },
});

export const updateRating = authenticatedMutation({
  args: {
    ratingId: v.id("ratings"),
    raterType: v.union(v.literal("Rider"), v.literal("Driver")),
    raterId: v.union(v.id("rider"), v.id("driver")),
    score: v.optional(v.number()),
    comment: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const rating = await ctx.db.get(args.ratingId);
    if (rating === null) throw new ConvexError("Rating not found");

    // Verify the caller is the one who submitted the rating
    const isOwner =
      args.raterType === "Rider"
        ? rating.riderId === args.raterId
        : rating.driverId === args.raterId;

    if (!isOwner || rating.raterType !== args.raterType) {
      throw new ConvexError("Unauthorized");
    }

    if (args.score !== undefined && (args.score < 1 || args.score > 5)) {
      throw new ConvexError("Score must be between 1 and 5");
    }

    const createdAt = new Date(rating._creationTime).getTime();
    if (Date.now() - createdAt > TWENTY_FOUR_HOURS) {
      throw new ConvexError(
        "Ratings can only be edited within 24 hours of submission",
      );
    }

    await ctx.db.patch(args.ratingId, {
      ...(args.score !== undefined && { score: args.score }),
      ...(args.comment !== undefined && { comment: args.comment }),
    });
  },
});
