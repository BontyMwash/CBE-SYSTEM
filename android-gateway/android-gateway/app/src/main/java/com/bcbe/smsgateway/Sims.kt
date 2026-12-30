// Copyright (c) 2026 B~CBE Analytics. All rights reserved.
//
// Sims.kt — lists the SIM cards in the phone.

package com.bcbe.smsgateway

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.telephony.SubscriptionManager
import androidx.core.content.ContextCompat

object Sims {
    data class Sim(val id: Int, val label: String)

    fun allowed(context: Context): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.READ_PHONE_STATE) == PackageManager.PERMISSION_GRANTED

    @SuppressLint("MissingPermission")
    fun list(context: Context): List<Sim> {
        if (!allowed(context)) return emptyList()
        val manager = context.getSystemService(SubscriptionManager::class.java) ?: return emptyList()
        return manager.activeSubscriptionInfoList.orEmpty().map {
            Sim(it.subscriptionId, "SIM ${it.simSlotIndex + 1} - ${it.carrierName}")
        }
    }
}
